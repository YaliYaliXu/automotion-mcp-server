import type OpenAI from 'openai'
import { chat, SEARCHING_REPLY } from './qwenChat'
import { resolveSearchIds } from '../db/carQueries'
import { runExternalSearch, webSearchEnabled, type CarCard } from '../search/pipeline'
import { parseSearchTarget, type SearchTarget } from '../search/searchTarget'

/**
 * Composes one /chat turn: the conversational LLM (slot filling) plus tier 1
 * of the AI search — the local carstat mirror — returning everything the
 * frontend needs in one response.
 *
 * - `filters` drives the existing local-inventory result query (unchanged).
 * - `cars` are the ranked local-mirror listings rendered as cards.
 * - `webSearch` is set when tier 2 (open web, other marketplaces) can run:
 *   the frontend POSTs `webSearch.target` to /chat/web after rendering `cars`.
 *
 * The search only runs once the assistant has actually decided to search
 * (`searchArgs` present), and any failure degrades gracefully to empty `cars`.
 */

export interface ChatHandlerResult {
  reply: string
  filters: Record<string, unknown> | null
  cars: CarCard[]
  webSearch: { target: SearchTarget } | null
}

/** Map a parsed SearchTarget onto the chat tool's searchArgs shape. */
function searchArgsFromTarget(target: SearchTarget): Record<string, unknown> {
  const args: Record<string, unknown> = { locale: target.locale }
  if (target.make) args.brand_name = target.make
  if (target.model) args.model_name = target.model
  if (target.bodyType) args.car_type = target.bodyType
  if (target.priceMax !== undefined) args.max_price_usd = target.priceMax
  if (target.priceMin !== undefined) args.min_price_usd = target.priceMin
  return args
}

export async function handleChatRequest(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  locale: string,
  model?: string
): Promise<ChatHandlerResult> {
  const result = await chat(messages, locale, model)
  let searchArgs = result.searchArgs ?? null
  let reply = result.reply

  // Safety net: the chat model sometimes ignores a complete first prompt and
  // asks the next interview question anyway. If the conversation already has
  // brand+model (or the user said "just search"), run the search and replace
  // the question with the searching confirmation.
  if (!searchArgs) {
    try {
      const parsed = await parseSearchTarget(messages, locale, model)
      if (parsed.ready) {
        searchArgs = searchArgsFromTarget(parsed.target)
        reply = locale === 'zh' ? SEARCHING_REPLY.zh : SEARCHING_REPLY.en
      }
    } catch (err) {
      console.error('[parseSearchTarget] fallback failed:', err)
    }
  }

  if (!searchArgs) {
    return { reply, filters: null, cars: [], webSearch: null }
  }

  // Resolve local-inventory dictionary ids for the frontend filter query.
  let resolvedIds: { brand_id?: number; model_id?: number } = {}
  try {
    resolvedIds = await resolveSearchIds(
      searchArgs.brand_name as string | undefined,
      searchArgs.model_name as string | undefined
    )
  } catch (err) {
    console.error('[resolveSearchIds] failed:', err)
  }
  const filters = { ...searchArgs, ...resolvedIds }

  let cars: CarCard[] = []
  let webSearch: ChatHandlerResult['webSearch'] = null
  try {
    const local = await runExternalSearch(messages, locale, { model })
    cars = local.cars
    if (local.status !== 'need_more_info' && webSearchEnabled()) webSearch = { target: local.target }
  } catch (err) {
    console.error('[localSearch] failed:', err)
  }

  return { reply, filters, cars, webSearch }
}
