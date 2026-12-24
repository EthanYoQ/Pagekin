import { localHostOf } from '../../src/shared/local-host'
export { resolveOpenAIChatCompletionsUrl } from '../../src/shared/openai-compatible-endpoint'

const KNOWN_OPENAI_COMPATIBLE_ROOTS = new Set([
  'https://api.openai.com',
  'https://api.deepseek.com',
])

const isLocalOllama = ({ protocol, port, hostname }: URL) => protocol === 'http:' && port === '11434' && localHostOf(hostname) !== null

export function ollamaOpenAIEmbeddingBaseUrl(baseUrl: string): string | undefined {
  try {
    const parsed = new URL(baseUrl.trim())
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/'
    if (
      !isLocalOllama(parsed)
      || pathname !== '/api'
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
    ) {
      return undefined
    }
    return `${parsed.protocol}//${parsed.host}/v1`
  } catch {
    return undefined
  }
}

export function buildOpenAIEmbeddingUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (URL.canParse(base)) {
    const parsed = new URL(base)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const pathname = parsed.pathname.replace(/\/+$/u, '')
      const rootWithoutQuery = `${parsed.protocol}//${parsed.host}${pathname}`
      if (pathname.endsWith('/embeddings')) {
        parsed.pathname = pathname
      } else if (/\/v\d+(?:[a-z0-9.-]*)$/iu.test(pathname)) {
        parsed.pathname = `${pathname}/embeddings`
      } else if (KNOWN_OPENAI_COMPATIBLE_ROOTS.has(rootWithoutQuery.toLowerCase()) || (pathname === '' && isLocalOllama(parsed))) {
        parsed.pathname = `${pathname}/v1/embeddings`
      } else {
        parsed.pathname = `${pathname}/embeddings`
      }
      return parsed.toString()
    }
  }
  return base.endsWith('/embeddings') ? base : `${base}/embeddings`
}
