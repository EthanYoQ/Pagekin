import type { MessageKey } from '../../src/i18n/messages/en-US'

export interface HttpReplyInput {
  status: number
  body: string
  contentType?: string
  knownJson?: boolean
  detail?: string
}

export function attachHiddenReply(target: object, reply?: HttpReplyInput): void {
  if (reply) Object.defineProperty(target, 'reply', { value: reply, enumerable: false, configurable: true })
}

interface AdviceRule {
  advice: MessageKey
  status?: (status: number) => boolean
  reply?: 'web-page' | RegExp | readonly RegExp[]
}

export const HTML_PREFIX_LIMIT = 8_192
const ADVICE_BODY_LIMIT = 32_768
const HTML_DOCUMENT_TAG = /^<(?:!doctype|html|head|body)\b/iu
const XML_DECLARATION_PREFIX = /^<\?xml\b/iu
const HTML_CONTENT_TYPE = /\b(?:text\/html|application\/xhtml\+xml)\b/iu
const HTML_TAG = /<(?:!doctype|!--|\?xml|[a-z][\w:-]*(?:\s|>|\/))/iu
const URL_OR_ROUTE_TOKEN = /https?:(?:\\\/\\\/|\/\/)[^\s"'`)\]>]+|(^|[\s"'`([<])(?:\\\/|\/)[^\s"'`)\]>]+/giu
const NO_FUNDS = /\b(?:no[_ ](?:balance|credits?|funds)|arrears|insufficient[_ ](?:user[_ ]|account[_ ])?(?:quota|balance|credits?|funds)|(?:balance|credits?|funds|quota)\s+(?:is\s+)?(?:insufficient|too\s+low|exhausted|depleted|used\s+up|zero|0\b)|out\s+of\s+(?:balance|credits?|funds|quota))\b|余额不足|余额(?:已)?(?:耗尽|用完|用尽|为零|为\s*0|归零)|没有余额|无余额|额度不足|额度(?:已)?(?:耗尽|用完|用尽)|欠费/iu
const NON_MODEL_TOKEN = String.raw`(?:top[-_]?[pk]|min[-_]?p|max[-_](?:completion[-_])?tokens|temperature|stream(?:ing)?|system|reasoning(?:[-_]effort)?|thinking(?:[-_]budget)?|response[-_]format|(?:presence|frequency|repetition)[-_]penalty|tool[-_]choice|parallel[-_]tool[-_]calls|function[-_]call|service[-_]tier|top[-_]logprobs|logprobs|tools?|functions?|modalities|audio|seed|stop|store|metadata|user|verbosity|endpoints?|routes?|paths?|urls?|apis?|param(?:eter)?s?|options?|config(?:uration)?s?|features?|modes?|fields?|inputs?|outputs?|versions?|services?|accounts?|permissions?|keys?|tokens?|quotas?)`
const NOT_NON_MODEL_TOKEN = String.raw`(?!\\?['"\x60]?${NON_MODEL_TOKEN}(?:$|[\s\\'"\x60,:;.!?)}\]]))`
const QUOTED_MODEL_TOKEN = String.raw`\\?['"\x60][\w./:@-]+\\?['"\x60]`
const MODEL_ID_TOKEN = String.raw`${NOT_NON_MODEL_TOKEN}(?:${QUOTED_MODEL_TOKEN}|[a-z_@]*[\d/.:-][\w./:@-]*)`
const MODEL_NAME_TOKEN = String.raw`${NOT_NON_MODEL_TOKEN}(?:${QUOTED_MODEL_TOKEN}|[\w./:@-]+)`
const MENTIONS_MODEL = /\bmodels?\b(?!\s+(?:endpoint|route|path|url|api)\b)/iu
const NOT_CHINESE = String.raw`[^\p{Script=Han}，。；\r\n]{0,80}`
const CN_MODEL_PARAM_NOUN = String.raw`(?:参数|配置|功能|特性|选项|字段|模式|输入|输出)`

const NO_SUCH_MODEL_PATTERNS: readonly RegExp[] = [
  /models?[._ ]?not[_ ]?(?:found|exist)\b/iu,
  new RegExp(String.raw`\bmodel\b(?!\s+${NON_MODEL_TOKEN}\b)[^\r\n]{0,80}\b(?:does not exist|isn't included in)\b`, 'iu'),
  /\bmodels\/[\w./:@'-]+\s+(?:is\s+)?not\s+(?:found|exist)\b/iu,
  new RegExp(String.raw`\bmodel(?:\s+${MODEL_NAME_TOKEN})?\s+(?:is\s+)?not\s+(?:found|exist)\b`, 'iu'),
  new RegExp(String.raw`(?:^|["'.:;]\s*)(?:(?:the|this)\s+(?:requested\s+|specified\s+)?)?model(?:\s+${MODEL_ID_TOKEN})?\s+is\s+not\s+supported\b(?=$|\s*[.,;:"'\x60})\]]|\s+anymore\b)`, 'iu'),
  /\b(?:not a valid|invalid|unknown|unrecognized)[_ ]models?(?:\s+(?:id|name|specified))?(?=$|\s*[:.,;'"\x60})\]]|\s+\\?['"\x60])/iu,
  /\bno[_ ]such[_ ]models?\b/iu,
  /\binvalid_?model\b/iu,
  /\bno endpoints found for\b/iu,
  /\bno models loaded\b/iu,
  /"not_found_error"[\s\S]{0,80}"model\s*:/iu,
  /"loc"\s*:\s*\[\s*"body"\s*,\s*"model"\s*\]/iu,
  new RegExp(`模型(?:名称|代码|或接入点)?${NOT_CHINESE}不存在`, 'iu'),
  new RegExp(`^(?![\\s\\S]*(?:权限|无权))[\\s\\S]*?(?:没有找到|未找到|找不到)(?:这个|该|名为)?${NOT_CHINESE}的?模型(?!(?:参数|配置|服务|列表|接口|端点|权限))`, 'iu'),
  new RegExp(String.raw`(?:无效|暂?不支持)的模型(?!\s*${CN_MODEL_PARAM_NOUN})(?:(?:名称|代码|标识|ID\b)|(?=$|[，。；：！？,.!?;:"'\x60！）)】\]])|(?:\s+|\s*=\s*)${MODEL_NAME_TOKEN}(?![\w./:@-])(?!\s*${CN_MODEL_PARAM_NOUN}))`, 'iu'),
  /暂?不支持(?:该|此|这个)模型(?=$|[\s"'`:：，。；！？,.!?;！）)】\]])/iu,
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

function parseJsonBody(body: string): unknown {
  const trimmed = body.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function isJsonBody(body: string): boolean {
  return parseJsonBody(body) !== undefined
}

export function extractJsonDetail(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  const parts: string[] = []
  const error = record.error
  if (typeof error === 'string') {
    if (error.trim()) parts.push(error.trim())
  } else if (typeof error === 'object' && error !== null) {
    const errMessage = !Array.isArray(error) ? (error as Record<string, unknown>).message : undefined
    if (typeof errMessage === 'string' && errMessage.trim()) parts.push(errMessage.trim())
    const serialized = JSON.stringify(error)
    if (serialized !== '{}' && serialized !== '[]') parts.push(serialized)
  }
  if (typeof record.message === 'string' && record.message.trim()) {
    parts.push(record.message.trim())
  }
  if (record.detail !== undefined && record.detail !== null) {
    const detailText = typeof record.detail === 'string' ? record.detail.trim() : JSON.stringify(record.detail)
    if (detailText && detailText !== '{}' && detailText !== '[]') parts.push(detailText)
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

export function isHtmlWebPage({ status, body, contentType, knownJson }: HttpReplyInput): boolean {
  if (hasHtmlDocumentPrefix(body)) return true
  if (!HTML_CONTENT_TYPE.test(contentType ?? '') || (knownJson ?? isJsonBody(body))) return false
  return (status >= 200 && status < 300) || HTML_TAG.test(body.slice(0, HTML_PREFIX_LIMIT))
}

const RULES: readonly AdviceRule[] = [
  { advice: 'error.connectionTestFreeModelOpenCodeOnly', status: is(429), reply: FREE_MODEL_ONLY_IN_OPENCODE },
  { advice: 'error.connectionTestRateLimited', status: is(429) },
  { advice: 'error.connectionTestKeyRejected', status: is(401) },
  { advice: 'error.connectionTestMethodNotAllowed', status: is(405) },
  { advice: 'error.connectionTestNotImplemented', status: is(501) },
  { advice: 'error.connectionTestNotEnabled', status: is(403), reply: NOT_ENABLED },
  { advice: 'error.connectionTestNotEnabled', status: is(400), reply: TRAINING_NOT_ALLOWED },
  { advice: 'error.connectionTestNotEnabled', status: is(400, 403, 404), reply: MODEL_NOT_ACTIVATED },
  { advice: 'error.connectionTestModelNotFound', status: is(200, 400, 404, 422), reply: NO_SUCH_MODEL_PATTERNS },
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

function replyEvidence(input: HttpReplyInput) {
  if (input.status === 402) return { text: '', webPage: false, noBalance: true }
  const { status, body, contentType, detail } = input
  let { knownJson } = input
  let parsed: unknown
  if (knownJson === undefined && !hasHtmlDocumentPrefix(body)
    && (HTML_CONTENT_TYPE.test(contentType ?? '') || (detail === undefined && body.length > ADVICE_BODY_LIMIT))) {
    parsed = parseJsonBody(body)
    knownJson = parsed !== undefined
  }
  const webPage = isHtmlWebPage({ status, body, contentType, knownJson })
  let text = ''
  if (!webPage) {
    const extracted = detail ?? (
      body.length > ADVICE_BODY_LIMIT && knownJson
        ? extractJsonDetail(parsed ?? parseJsonBody(body))
        : undefined
    )
    text = (extracted ? `${extracted}\n${body}` : body).slice(0, ADVICE_BODY_LIMIT).replace(URL_OR_ROUTE_TOKEN, '$1 ')
  }
  return { text, webPage, noBalance: NO_FUNDS.test(text) }
}

export function isInsufficientBalance(input: HttpReplyInput): boolean {
  return replyEvidence(input).noBalance
}

export function connectionAdvice(input: HttpReplyInput): MessageKey {
  const { status } = input
  if (status === 407) return 'error.proxyLoginRequired'
  const { text, webPage, noBalance } = replyEvidence(input)
  if (noBalance) return 'error.connectionTestNoBalance'
  const matches = ({ status: statusFits, reply }: AdviceRule) => (statusFits?.(status) ?? true)
    && (reply === undefined || matchesReply(reply, text, webPage))
  return RULES.find(matches)?.advice ?? 'error.modelRequestHttp'
}
