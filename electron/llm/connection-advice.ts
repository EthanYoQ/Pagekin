import type { MessageKey } from '../../src/i18n/messages/en-US'

export interface HttpReplyInput {
  status: number
  body: string
  contentType?: string
}

interface AdviceRule {
  advice: MessageKey
  status?: (status: number) => boolean
  reply?: 'web-page' | RegExp | readonly RegExp[]
}

const HTML_PREFIX_LIMIT = 8_192
const HTML_DOCUMENT_TAG = /^<(?:!doctype|html|head|body)\b/iu
const XML_DECLARATION_PREFIX = /^<\?xml\b/iu
const HTML_CONTENT_TYPE = /\b(?:text\/html|application\/xhtml\+xml)\b/iu
const HTML_TAG = /<(?:!doctype|!--|\?xml|[a-z][\w:-]*(?:\s|>|\/))/iu
const NO_FUNDS = /(?<![a-z])balance(?![a-z])|insufficient[_ ](?:\w+[_ ])?(?:quota|credits?|funds)|余额|额度不足|欠费/iu
const MENTIONS_MODEL = /(?<!\/[^\s"]*)models?\b(?!\s+(?:endpoint|route|path|url|api)\b)/iu
const MODEL_WORD_SOURCE = String.raw`(?<!\/[^\s"]*)models?`
const SINGULAR_MODEL_SOURCE = String.raw`(?<!\/[^\s"]*)model`
const MODEL_ID_TOKEN = String.raw`(?:\\?['"\x60][\w./:@-]+\\?['"\x60]|(?=[-\w./:@]*[\d/:-])[\w./:@-]+)`
const NOT_CHINESE = String.raw`[^\p{Script=Han}，。；\r\n]{0,80}`

const NO_SUCH_MODEL_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`${MODEL_WORD_SOURCE}[._ ]?not[_ ]?(?:found|exist)\b`, 'iu'),
  new RegExp(String.raw`${SINGULAR_MODEL_SOURCE}\b[^\r\n]{0,80}\b(?:does not exist|isn't included in)\b`, 'iu'),
  /(?<!\/[^\s"]*)models\/[\w./:@'-]+\s+(?:is\s+)?not\s+(?:found|exist)\b/iu,
  new RegExp(String.raw`${SINGULAR_MODEL_SOURCE}\s+${MODEL_ID_TOKEN}\s+(?:is\s+)?not\s+(?:found|exist)\b`, 'iu'),
  new RegExp(String.raw`(?:^|["'.:;]\s*)(?:the\s+(?:requested\s+|specified\s+)?)?model(?:\s+${MODEL_ID_TOKEN})?\s+is\s+not\s+supported\b`, 'iu'),
  /\b(?:not a valid|invalid|unknown|unrecognized)[_ ]models?(?:\s+(?:id|name|specified))?(?=$|\s*[:.,;'"\x60})\]]|\s+\\?['"\x60])/iu,
  /\bno[_ ]such[_ ]models?\b/iu,
  /\binvalid_?model\b/iu,
  /\bno endpoints found for\b/iu,
  /\bno models loaded\b/iu,
  /"not_found_error"[\s\S]{0,80}"model\s*:/iu,
  /"loc"\s*:\s*\[\s*"body"\s*,\s*"model"\s*\]/iu,
  new RegExp(`模型(?:名称|代码|或接入点)?${NOT_CHINESE}不存在`, 'iu'),
  new RegExp(`^(?![\\s\\S]*(?:权限|无权))[\\s\\S]*?(?:没有找到|未找到|找不到)(?:这个|该|名为)?${NOT_CHINESE}的?模型(?!(?:参数|配置|服务|列表|接口|端点|权限))`, 'iu'),
  /(?:不支持|无效)的模型(?:(?:名称|代码|标识|ID\b)|(?=$|[\s"'`:：，。；！）)】\]]))/iu,
  /(?:暂?不支持|不支持)(?:该|此|这个)模型(?=$|[\s"'`:：，。；！）)】\]])/iu,
]

const NOT_ENABLED = /subscription\b.{0,20}\b(?:ended|expired|required)\b|requires global regions/iu
const TRAINING_NOT_ALLOWED = /allow paid endpoints that train on request data/iu
const MODEL_NOT_ACTIVATED = /\bModelNot(?:Open|Subscribed)\b|not activated the model\b|(?:模型|服务)(?:服务)?(?:暂?未开通|尚未开通)|请先(?:在控制台)?开通(?:该|此)?模型/iu
const FREE_MODEL_ONLY_IN_OPENCODE = /free models work in opencode\b/iu
const notServerFault = (status: number) => status < 500
const serverFault = (status: number) => status === 500 || (status >= 502 && status < 600)
const is = (...statuses: number[]) => (status: number) => statuses.includes(status)

function hasHtmlDocumentPrefix(body: string): boolean {
  const prefix = body.slice(0, HTML_PREFIX_LIMIT)
  let cursor = 0
  while (cursor < prefix.length) {
    while (cursor < prefix.length && /\s/u.test(prefix[cursor]!)) cursor += 1
    if (prefix.startsWith('<!--', cursor)) {
      const end = prefix.indexOf('-->', cursor + 4)
      if (end < 0) return false
      cursor = end + 3
      continue
    }
    if (XML_DECLARATION_PREFIX.test(prefix.slice(cursor, cursor + 7))) {
      const end = prefix.indexOf('?>', cursor + 5)
      if (end < 0) return false
      cursor = end + 2
      continue
    }
    break
  }
  return HTML_DOCUMENT_TAG.test(prefix.slice(cursor, cursor + 16))
}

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
  if (hasHtmlDocumentPrefix(body)) return true
  if (!HTML_CONTENT_TYPE.test(contentType ?? '') || isJsonBody(body)) return false
  return (status >= 200 && status < 300) || HTML_TAG.test(body.slice(0, HTML_PREFIX_LIMIT))
}

const RULES: readonly AdviceRule[] = [
  { advice: 'error.proxyLoginRequired', status: is(407) },
  { advice: 'error.connectionTestNoBalance', status: is(402) },
  { advice: 'error.connectionTestNoBalance', reply: NO_FUNDS },
  { advice: 'error.connectionTestNoBalance', status: is(429), reply: /insufficient/iu },
  { advice: 'error.connectionTestFreeModelOpenCodeOnly', status: is(429), reply: FREE_MODEL_ONLY_IN_OPENCODE },
  { advice: 'error.connectionTestRateLimited', status: is(429) },
  { advice: 'error.connectionTestKeyRejected', status: is(401) },
  { advice: 'error.connectionTestMethodNotAllowed', status: is(405) },
  { advice: 'error.connectionTestNotEnabled', status: is(403), reply: NOT_ENABLED },
  { advice: 'error.connectionTestNotEnabled', status: is(400), reply: TRAINING_NOT_ALLOWED },
  { advice: 'error.connectionTestNotEnabled', status: is(400, 403, 404), reply: MODEL_NOT_ACTIVATED },
  { advice: 'error.connectionTestModelNotFound', status: is(400, 404, 422), reply: NO_SUCH_MODEL_PATTERNS },
  { advice: 'error.connectionTestWebPage', status: notServerFault, reply: 'web-page' },
  { advice: 'error.connectionTestKeyRejected', status: is(403) },
  { advice: 'error.connectionTestNoBalance', status: notServerFault, reply: /quota/iu },
  { advice: 'error.connectionTestModelNotFound', status: is(404), reply: MENTIONS_MODEL },
  { advice: 'error.connectionTestAddressNotFound', status: is(404) },
  { advice: 'error.connectionTestServerUnavailable', status: serverFault },
]

function matchesReply(reply: NonNullable<AdviceRule['reply']>, body: string, webPage: boolean): boolean {
  if (reply === 'web-page') return webPage
  if (webPage) return false
  return reply instanceof RegExp ? reply.test(body) : reply.some(pattern => pattern.test(body))
}

export function connectionAdvice(input: HttpReplyInput): MessageKey {
  const { status, body } = input
  const webPage = isHtmlWebPage(input)
  const matches = ({ status: statusFits, reply }: AdviceRule) => (statusFits?.(status) ?? true)
    && (reply === undefined || matchesReply(reply, body, webPage))
  return RULES.find(matches)?.advice ?? 'error.modelRequestHttp'
}
