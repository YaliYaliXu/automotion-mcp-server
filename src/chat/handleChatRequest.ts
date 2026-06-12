import type OpenAI from 'openai'
import { chat } from './qwenChat'
import { resolveSearchIds } from '../db/carQueries'
import { runExternalSearch, type CarCard } from '../search/pipeline'

/**
 * Composes one /chat turn: the conversational LLM (local-inventory slot filling)
 * plus the external web-search pipeline (Guazi/Dongchedi), returning everything
 * the frontend needs in one response.
 *
 * - `filters` drives the existing local-inventory result query (unchanged).
 * - `cars` are the ranked, translated external listings rendered as cards.
 *
 * The external pipeline only runs once the assistant has actually decided to
 * search (`searchArgs` present) AND the feature is configured, and any failure
 * degrades gracefully to an empty `cars` list — local results never depend on it.
 */

export interface ChatHandlerResult {
  reply: string
  filters: Record<string, unknown> | null
  cars: CarCard[]
}

/** External search is on unless explicitly disabled, and needs a Tavily key. */
function externalSearchEnabled(): boolean {
  return process.env.EXTERNAL_SEARCH_ENABLED !== 'false' && !!process.env.TAVILY_API_KEY
}

export async function handleChatRequest(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  locale: string,
  model?: string
): Promise<ChatHandlerResult> {
  const result = await chat(messages, locale, model)

  // Resolve local-inventory dictionary ids for the frontend filter query.
  let filters: Record<string, unknown> | null = null
  if (result.searchArgs) {
    let resolvedIds: { brand_id?: number; model_id?: number } = {}
    try {
      resolvedIds = await resolveSearchIds(
        result.searchArgs.brand_name as string | undefined,
        result.searchArgs.model_name as string | undefined
      )
    } catch (err) {
      console.error('[resolveSearchIds] failed:', err)
    }
    filters = { ...result.searchArgs, ...resolvedIds }
  }

  // External web search runs alongside local results.
  let cars: CarCard[] = []
  if (result.searchArgs && externalSearchEnabled()) {
    try {
      const ext = await runExternalSearch(messages, locale, { model })
      if (ext.status === 'ok') cars = ext.cars
    } catch (err) {
      console.error('[externalSearch] failed:', err)
    }
  }

  return { reply: result.reply, filters, cars }
}
