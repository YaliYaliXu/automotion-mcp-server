import OpenAI from 'openai'
import { getChatClient } from '../chat/providers'
import { resolveSearchIds } from '../db/carQueries'

/**
 * Stage-1 of the external-search pipeline.
 *
 * Turns a free-form conversation into a structured {@link SearchTarget} the rest
 * of the pipeline (Tavily search → extraction → scoring) consumes. Make/model are
 * resolved against the local dictionary (am_sys_brand / am_sys_series_model) so
 * downstream steps share the same canonical ids as local inventory.
 *
 * This module performs exactly ONE LLM call (a forced function call for
 * structured extraction). All readiness/gating logic afterwards is deterministic.
 */

export interface SearchTarget {
  /** Brand, English or Chinese, as the user expressed it (e.g. "Toyota", "丰田"). */
  make?: string
  /** Model name (e.g. "Camry", "凯美瑞", "Wildlander"). */
  model?: string
  /** Resolved dictionary id for make, if it matched am_sys_brand. */
  brandId?: number
  /** Resolved dictionary id for model, if it matched am_sys_series_model. */
  modelId?: number
  /** Canonical Chinese brand name from the dictionary, when resolved. Used to
   *  build a Chinese-language Tavily query that hits the real Chinese sites. */
  makeZh?: string
  /** Canonical Chinese model name from the dictionary, when resolved. */
  modelZh?: string
  /** English brand name when the user wrote it in another language (丰田 → "Toyota"). */
  makeEn?: string
  /** English model name when the user wrote it in another language (威兰达 → "Wildlander"). */
  modelEn?: string
  /** Body type: sedan | suv | hatchback | mpv | van | pickup | coupe | sports | wagon | convertible. */
  bodyType?: string
  /** Model year (年款), the value scoring matches on. NOT registration year. */
  year?: number
  /** Engine displacement in litres, e.g. 2.0. */
  displacement?: number
  /** Transmission family: AT | MT | CVT | DCT | AMT. */
  transmission?: string
  /** Drivetrain: FWD | RWD | AWD | 4WD. */
  drivetrain?: string
  /** Powertrain: gasoline | diesel | hybrid | phev | ev. */
  powertrain?: string
  /** Trim / edition text (e.g. "Luxury Plus Edition"). Fuzzy-matched later. */
  trim?: string
  /** Min price in USD. */
  priceMin?: number
  /** Max price in USD. */
  priceMax?: number
  /** Max mileage in km. */
  mileageMax?: number
  /** Free-text location preference (city/province). */
  location?: string
  /** Locale the reply/translation should target. */
  locale: string
}

export interface ParseResult {
  target: SearchTarget
  /**
   * Priority-ordered slots that are still empty. The chat layer asks for the
   * first one. Empty when the target is ready (or user opted out via "any").
   */
  missingSlots: string[]
  /** True when we have enough to run an external search. */
  ready: boolean
  /** True when the user signalled "any / no preference / just search". */
  anyPreference: boolean
}

/**
 * Slots required before an external search is worth running. Mirrors the
 * deterministic scoring hard-gate (make + model). Everything else refines rank
 * but is not required to fire a search.
 */
const REQUIRED_SLOTS = ['make', 'model'] as const

/**
 * Full slot priority order used to decide which question to ask next. Matches
 * the slot-filling order in the chat system prompt.
 */
const SLOT_PRIORITY = ['make', 'model', 'year', 'powertrain', 'transmission', 'drivetrain', 'trim', 'priceMax'] as const

const EXTRACT_TOOL: OpenAI.Chat.ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'set_search_target',
    description:
      'Record the structured car-search criteria gathered so far from the conversation. ' +
      'Only include a field when the user has actually expressed it; omit unknown fields. ' +
      'Set any_preference to true ONLY when the user explicitly says they have no further ' +
      'constraints (e.g. "any", "no preference", "doesn\'t matter", "just search", "show me everything").',
    parameters: {
      type: 'object',
      properties: {
        make: { type: 'string', description: 'Car brand, English or Chinese, e.g. "Toyota" or "丰田".' },
        model: { type: 'string', description: 'Model name, e.g. "Camry", "Wildlander", "凯美瑞".' },
        make_en: { type: 'string', description: 'English/international brand name if you know it, e.g. 丰田 → "Toyota". Omit if unsure.' },
        model_en: { type: 'string', description: 'English/international model name if you know it, e.g. 威兰达 → "Wildlander". Omit if unsure.' },
        body_type: {
          type: 'string',
          enum: ['sedan', 'suv', 'hatchback', 'mpv', 'van', 'pickup', 'coupe', 'sports', 'wagon', 'convertible'],
          description: 'Body type.',
        },
        year: { type: 'integer', description: 'Model year (年款), e.g. 2022.' },
        displacement: { type: 'number', description: 'Engine displacement in litres, e.g. 2.0.' },
        transmission: { type: 'string', enum: ['AT', 'MT', 'CVT', 'DCT', 'AMT'], description: 'Transmission family.' },
        drivetrain: { type: 'string', enum: ['FWD', 'RWD', 'AWD', '4WD'], description: 'Drivetrain layout.' },
        powertrain: { type: 'string', enum: ['gasoline', 'diesel', 'hybrid', 'phev', 'ev'], description: 'Powertrain type.' },
        trim: { type: 'string', description: 'Trim / edition, e.g. "Luxury Plus Edition".' },
        price_min_usd: { type: 'number', description: 'Minimum budget in USD.' },
        price_max_usd: { type: 'number', description: 'Maximum budget in USD.' },
        mileage_max_km: { type: 'number', description: 'Maximum mileage in km.' },
        location: { type: 'string', description: 'Preferred city or province.' },
        any_preference: { type: 'boolean', description: 'True if the user explicitly opted out of further criteria.' },
      },
    },
  },
}

const EXTRACT_SYSTEM_PROMPT =
  'You extract structured used-car search criteria from a conversation. ' +
  'Call set_search_target exactly once with only the fields the user has actually stated. ' +
  'Do not guess or invent values. Normalise units: prices to USD, displacement to litres, mileage to km.'

interface RawTarget {
  make?: string
  model?: string
  make_en?: string
  model_en?: string
  body_type?: string
  year?: number
  displacement?: number
  transmission?: string
  drivetrain?: string
  powertrain?: string
  trim?: string
  price_min_usd?: number
  price_max_usd?: number
  mileage_max_km?: number
  location?: string
  any_preference?: boolean
}

/** Map the LLM's snake_case extraction onto a SearchTarget (no resolution yet). */
function rawToTarget(raw: RawTarget, locale: string): SearchTarget {
  const t: SearchTarget = { locale }
  if (raw.make) t.make = raw.make.trim()
  if (raw.model) t.model = raw.model.trim()
  if (raw.make_en && raw.make_en.trim() !== t.make) t.makeEn = raw.make_en.trim()
  if (raw.model_en && raw.model_en.trim() !== t.model) t.modelEn = raw.model_en.trim()
  if (raw.body_type) t.bodyType = raw.body_type
  if (typeof raw.year === 'number') t.year = raw.year
  if (typeof raw.displacement === 'number') t.displacement = raw.displacement
  if (raw.transmission) t.transmission = raw.transmission
  if (raw.drivetrain) t.drivetrain = raw.drivetrain
  if (raw.powertrain) t.powertrain = raw.powertrain
  if (raw.trim) t.trim = raw.trim.trim()
  if (typeof raw.price_min_usd === 'number') t.priceMin = raw.price_min_usd
  if (typeof raw.price_max_usd === 'number') t.priceMax = raw.price_max_usd
  if (typeof raw.mileage_max_km === 'number') t.mileageMax = raw.mileage_max_km
  if (raw.location) t.location = raw.location.trim()
  return t
}

const STRING_FIELDS = [
  'make', 'model', 'makeZh', 'modelZh', 'makeEn', 'modelEn', 'bodyType',
  'transmission', 'drivetrain', 'powertrain', 'trim', 'location',
] as const
const NUMBER_FIELDS = ['brandId', 'modelId', 'year', 'displacement', 'priceMin', 'priceMax', 'mileageMax'] as const

/**
 * Rebuild a SearchTarget from untrusted JSON (the target a client echoes back
 * to /chat/web). Keeps only known fields of the right type.
 *
 * @returns null when the input has no make (nothing worth searching).
 */
export function sanitizeSearchTarget(input: unknown, locale: string): SearchTarget | null {
  if (!input || typeof input !== 'object') return null
  const src = input as Record<string, unknown>
  const t: SearchTarget = { locale }
  const out = t as unknown as Record<string, unknown>
  for (const f of STRING_FIELDS) {
    const v = src[f]
    if (typeof v === 'string' && v.trim() !== '') out[f] = v.trim().slice(0, 100)
  }
  for (const f of NUMBER_FIELDS) {
    const v = src[f]
    if (typeof v === 'number' && Number.isFinite(v)) out[f] = v
  }
  return t.make ? t : null
}

/** True when a SearchTarget field holds a usable value. */
function hasSlot(target: SearchTarget, slot: string): boolean {
  const v = (target as unknown as Record<string, unknown>)[slot]
  return v !== undefined && v !== null && v !== ''
}

/**
 * Parse the conversation into a structured, dictionary-resolved SearchTarget and
 * decide whether it is ready for an external search.
 */
export async function parseSearchTarget(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  locale: string,
  model?: string
): Promise<ParseResult> {
  const { client, model: modelName } = getChatClient(model)

  const response = await client.chat.completions.create({
    model: modelName,
    messages: [{ role: 'system', content: EXTRACT_SYSTEM_PROMPT }, ...messages],
    tools: [EXTRACT_TOOL],
    tool_choice: { type: 'function', function: { name: 'set_search_target' } },
  })

  const toolCall = response.choices[0]?.message?.tool_calls?.[0]
  let raw: RawTarget = {}
  if (toolCall?.function?.arguments) {
    try {
      raw = JSON.parse(toolCall.function.arguments) as RawTarget
    } catch {
      raw = {}
    }
  }

  const target = rawToTarget(raw, locale)

  // Resolve make/model against the local dictionary so downstream steps share
  // canonical ids. Failure is non-fatal — we keep the free-text values.
  if (target.make) {
    try {
      const ids = await resolveSearchIds(target.make, target.model)
      if (ids.brand_id !== undefined) target.brandId = ids.brand_id
      if (ids.model_id !== undefined) target.modelId = ids.model_id
      if (ids.brand_name_zh) target.makeZh = ids.brand_name_zh
      if (ids.model_name_zh) target.modelZh = ids.model_name_zh
    } catch {
      // dictionary lookup is best-effort; ignore failures
    }
  }

  const anyPreference = raw.any_preference === true
  const missingRequired = REQUIRED_SLOTS.filter((s) => !hasSlot(target, s))
  const ready = anyPreference || missingRequired.length === 0
  const missingSlots = ready ? [] : SLOT_PRIORITY.filter((s) => !hasSlot(target, s))

  return { target, missingSlots, ready, anyPreference }
}
