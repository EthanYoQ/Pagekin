import { geminiModelUrl } from './gemini-endpoint'
import { parseModelUrl } from './model-url'
import { sha256Hex } from './sha256'

export function resolveOpenAIChatCompletionsUrl(baseUrl: string, provider: string): string {
  const endpoint = parseModelUrl(baseUrl)
  const configuredPath = endpoint.pathname.replace(/\/+$/u, '')

  if (configuredPath.endsWith('/chat/completions')) {
    endpoint.pathname = configuredPath
  } else if (configuredPath.endsWith('/chat')) {
    endpoint.pathname = `${configuredPath}/completions`
  } else if (!configuredPath || provider === 'novelai') {
    endpoint.pathname = `${configuredPath}/v1/chat/completions`
  } else {
    endpoint.pathname = `${configuredPath}/chat/completions`
  }

  return endpoint.toString()
}

export function resolveReasoningRequestUrl(profile: {
  protocol?: unknown
  baseUrl?: unknown
  provider?: unknown
}): string | null {
  if (
    profile.protocol !== 'openai'
    || typeof profile.baseUrl !== 'string'
    || typeof profile.provider !== 'string'
  ) {
    return null
  }
  try {
    return resolveOpenAIChatCompletionsUrl(profile.baseUrl, profile.provider)
  } catch {
    return null
  }
}

export function resolveReasoningRequestFingerprint(profile: {
  protocol?: unknown
  baseUrl?: unknown
  provider?: unknown
  modelName?: unknown
}): string | null {
  if (profile.protocol === 'gemini') {
    if (typeof profile.baseUrl !== 'string' || typeof profile.modelName !== 'string' || !profile.modelName.trim()) return null
    try {
      const url = new URL(geminiModelUrl(profile.baseUrl, profile.modelName.trim(), 'streamGenerateContent'))
      url.username = url.password = url.search = url.hash = ''
      return `sha256:${sha256Hex(url.toString())}`
    } catch {
      return null
    }
  }
  const requestUrl = resolveReasoningRequestUrl(profile)
  return requestUrl === null ? null : `sha256:${sha256Hex(requestUrl)}`
}
