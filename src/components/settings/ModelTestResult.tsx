import type { ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { failureText, resultFailure } from '../../i18n/app-errors'
import type { MessageKey } from '../../i18n/messages/en-US'
import type { FailureCode } from '../../shared/failure'
import type { ConnectionTestRequest, ConnectionTestResult } from '../../shared/ipc-channels'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { Notice } from '../ui/Notice'
import { showSettingsPage } from './unsaved-settings'

const PROXY_FAILURES: ReadonlySet<string | undefined> = new Set<FailureCode>(['PROXY_UNREACHABLE', 'PROXY_LOGIN_REQUIRED'])
const PROXY_NOTES: ReadonlySet<string | undefined> = new Set<MessageKey>(['error.proxyUnreachable', 'error.proxyLoginRequired'])

const revealActions = (element: HTMLDivElement | null) => element?.scrollIntoView({ block: 'nearest' })

export function ModelTestResult({ result, actions }: { result: ConnectionTestResult; actions?: ReactNode }) {
  const text = useLocaleStore(s => s.text)
  if (result.success) return null
  const toProxy = result.suggestProxy || PROXY_FAILURES.has(result.failure?.code) || PROXY_NOTES.has(result.failure?.note?.key)
  const reason = failureText(currentInterfaceLocale(), resultFailure(result))
  const noticeActions = (actions || toProxy) ? (
    <>
      {actions}
      {toProxy && (
        <Button variant="secondary" size="sm" onClick={() => showSettingsPage('proxy')}>
          {text('设置代理', 'Set up proxy', 'プロキシを設定')}
        </Button>
      )}
    </>
  ) : undefined

  return (
    <div
      ref={actions ? revealActions : undefined}
      data-connection-test="failed"
      role="alert"
      className="stage-set-test-failed"
    >
      <Notice tone="danger" title={reason} actions={noticeActions}>
        {result.suggestProxy && (
          <p>
            {text(
              '用代理软件上网的话，请到「设置 → 网络代理」填写地址。',
              'If you use a proxy app, enter its address in Settings > Network proxy.',
              'プロキシアプリを使っている場合は、「設定 → ネットワークプロキシ」にアドレスを入力してください。',
            )}
          </p>
        )}
        {result.request && <RequestDetails request={result.request} />}
      </Notice>
    </div>
  )
}

function RequestDetails({ request: { url, status, body } }: { request: ConnectionTestRequest }) {
  const text = useLocaleStore(s => s.text)
  return (
    <details className="stage-set-details">
      <summary>
        <ChevronRight size={14} aria-hidden="true" />
        <span>
          {status === undefined
            ? text('查看请求地址', 'Show request URL', 'リクエスト先を表示')
            : text('查看请求地址和服务返回', 'Show request URL and response', 'リクエスト先とサービスの応答を表示')}
        </span>
      </summary>
      <dl className="stage-set-details-inset">
        <div>
          <dt>{text('实际请求地址', 'Request URL', '実際のリクエスト先')}</dt>
          <dd className="stage-set-details-mono">{url}</dd>
        </div>
        {status !== undefined && (
          <div>
            <dt>{text(`服务返回（HTTP ${status}）`, `Response (HTTP ${status})`, `サービスの応答（HTTP ${status}）`)}</dt>
            <dd tabIndex={0} className={body ? 'stage-set-details-mono stage-set-details-scroll' : 'stage-set-details-scroll'}>
              {body || text('没有内容', 'Empty', '内容なし')}
            </dd>
          </div>
        )}
      </dl>
    </details>
  )
}
