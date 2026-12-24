import type { MessageKey } from '../../src/i18n/messages/en-US'

export interface HttpReplyInput {
  status: number
  body: string
  contentType?: string
}

interface AdviceRule {
  advice: MessageKey
  status?: (status: number) => boolean
  reply?: 'web-page' | RegExp
}

const HTML_DOCUMENT = /^\s*(?:(?:<!--[\s\S]*?-->|<\?xml\b[\s\S]*?\?>)\s*)*<(?:!doctype|html|head|body)\b/iu
const HTML_CONTENT_TYPE = /\b(?:text\/html|application\/xhtml\+xml)\b/iu
const HTML_TAG = /<(?:!doctype|!--|\?xml|[a-z][\w:-]*(?:\s|>|\/))/iu
const NO_FUNDS = /(?<![a-z])balance(?![a-z])|insufficient[_ ](?:\w+[_ ])?(?:quota|credits?|funds)|余额|额度不足|欠费/iu
const MENTIONS_MODEL = /(?<!\/[^\s"]*)models?/iu
const NOT_CHINESE = String.raw`[^\p{Script=Han}，。；]{0,80}`
const NO_SUCH_MODEL = new RegExp([
  String.raw`${MENTIONS_MODEL.source}(?:[._ ]?not[_ ]?(?:found|exist)\b|\b.{0,80}\b(?:does not exist|isn't included in)|\/[\w./:@'-]+\s+(?:is\s+)?not\s+(?:found|exist)\b|\s+(?:[\w./:@'\\\x60"[\]()-]+\s+)?(?:is\s+)?not\s+(?:found|exist|supported)\b)`,
  String.raw`\b(?:not a valid|invalid|unknown|unrecognized)[_ ]models?(?:\s+(?:id|name|specified))?(?=$|\s*[:.,;'"\x60})\]]|\s+['"\x60])`,
  String.raw`\bno[_ ]such[_ ]models?\b`,
  String.raw`\binvalid_?model\b`,
  String.raw`\bno endpoints found for\b`,
  String.raw`\bno models loaded\b`,
  String.raw`"not_found_error"[\s\S]{0,80}"model\s*:`,
  String.raw`"loc"\s*:\s*\[\s*"body"\s*,\s*"model"\s*\]`,
  `模型(?:名称|代码|或接入点)?${NOT_CHINESE}不存在`,
  `^(?![^]*(?:权限|无权))[^]*(?:没有找到|未找到|找不到)(?:这个|该|名为)?${NOT_CHINESE}的?模型`,
  `(?:不支持|无效)的模型(?:名称|代码|ID)?`,
].join('|'), 'iu')
const NOT_ENABLED = /subscription\b.{0,20}\b(?:ended|expired|required)\b|requires global regions/iu
const TRAINING_NOT_ALLOWED = /allow paid endpoints that train on request data/iu
const MODEL_NOT_ACTIVATED = /\bModelNot(?:Open|Subscribed)\b|not activated the model\b|(?:模型|服务)(?:服务)?(?:暂?未开通|尚未开通)|请先(?:在控制台)?开通(?:该|此)?模型/iu
const FREE_MODEL_ONLY_IN_OPENCODE = /free models work in opencode\b/iu
const notServerFault = (status: number) => status < 500
const serverFault = (status: number) => status === 500 || (status >= 502 && status < 600)
const is = (...statuses: number[]) => (status: number) => statuses.includes(status)

function isJsonBody(body: string): boolean {
  const trimmed = body.trim()
  if (!trimmed) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

export function isHtmlWebPage({ status, body, contentType }: HttpReplyInput): boolean {
  if (HTML_DOCUMENT.test(body)) return true
  if (!HTML_CONTENT_TYPE.test(contentType ?? '') || isJsonBody(body)) return false
  return (status >= 200 && status < 300) || HTML_TAG.test(body)
}

const RULES: readonly AdviceRule[] = [
  { advice: 'error.proxyLoginRequired', status: is(407) },
  { advice: 'error.connectionTestNoBalance', status: is(402) },
  { advice: 'error.connectionTestNoBalance', reply: NO_FUNDS },
  { advice: 'error.connectionTestNoBalance', status: is(429), reply: /insufficient/iu },
  { advice: 'error.connectionTestFreeModelOpenCodeOnly', status: is(429), reply: FREE_MODEL_ONLY_IN_OPENCODE },
  { advice: 'error.connectionTestRateLimited', status: is(429) },
  { advice: 'error.connectionTestNotEnabled', status: is(403), reply: NOT_ENABLED },
  { advice: 'error.connectionTestNotEnabled', status: is(400), reply: TRAINING_NOT_ALLOWED },
  { advice: 'error.connectionTestNotEnabled', status: is(400, 403, 404), reply: MODEL_NOT_ACTIVATED },
  { advice: 'error.connectionTestModelNotFound', reply: NO_SUCH_MODEL },
  { advice: 'error.connectionTestKeyRejected', status: is(401) },
  { advice: 'error.connectionTestMethodNotAllowed', status: is(405) },
  { advice: 'error.connectionTestWebPage', status: notServerFault, reply: 'web-page' },
  { advice: 'error.connectionTestKeyRejected', status: is(403) },
  { advice: 'error.connectionTestNoBalance', status: notServerFault, reply: /quota/iu },
  { advice: 'error.connectionTestModelNotFound', status: is(404), reply: MENTIONS_MODEL },
  { advice: 'error.connectionTestAddressNotFound', status: is(404) },
  { advice: 'error.connectionTestServerUnavailable', status: serverFault },
]

export function connectionAdvice(input: HttpReplyInput): MessageKey {
  const { status, body } = input
  const webPage = isHtmlWebPage(input)
  const matches = ({ status: statusFits, reply }: AdviceRule) => (statusFits?.(status) ?? true)
    && (reply === undefined || (reply === 'web-page' ? webPage : !webPage && reply.test(body)))
  return RULES.find(matches)?.advice ?? 'error.modelRequestHttp'
}
