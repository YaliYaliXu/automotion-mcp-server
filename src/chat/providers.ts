import OpenAI from 'openai'

// All three providers expose OpenAI-compatible chat-completions endpoints,
// so a single OpenAI client works for each — only baseURL / apiKey / model differ.
export type ModelKey = 'qwen' | 'deepseek' | 'doubao'

interface ProviderConfig {
  baseURL: string
  apiKeyEnv: string
  model: string
}

const PROVIDERS: Record<ModelKey, ProviderConfig> = {
  qwen: {
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    model: process.env.QWEN_MODEL || 'qwen-plus',
  },
  deepseek: {
    baseURL: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
  },
  doubao: {
    // Volcengine Ark; DOUBAO_MODEL may be a model name or an endpoint id (ep-...)
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKeyEnv: 'DOUBAO_API_KEY',
    model: process.env.DOUBAO_MODEL || 'doubao-pro-32k',
  },
}

export const DEFAULT_MODEL: ModelKey =
  (process.env.DEFAULT_CHAT_MODEL as ModelKey) in PROVIDERS
    ? (process.env.DEFAULT_CHAT_MODEL as ModelKey)
    : 'qwen'

/** Map an arbitrary (possibly user-supplied) key to a known provider. */
export function resolveModel(key?: string): ModelKey {
  return key && key in PROVIDERS ? (key as ModelKey) : DEFAULT_MODEL
}

export interface ChatClient {
  client: OpenAI
  model: string
  provider: ModelKey
}

/** Build an OpenAI-compatible client for the chosen provider. */
export function getChatClient(key?: string): ChatClient {
  const provider = resolveModel(key)
  const cfg = PROVIDERS[provider]
  const client = new OpenAI({
    apiKey: process.env[cfg.apiKeyEnv],
    baseURL: cfg.baseURL,
  })
  return { client, model: cfg.model, provider }
}
