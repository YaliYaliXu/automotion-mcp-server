import { createHash } from 'crypto'
import OpenAI from 'openai'
import { getChatClient } from '../chat/providers'
import { resolveSearchIds } from '../db/carQueries'
import type { ListingHit } from './tavily'
import type { ExtractedCar } from './types'

/**
 * Step 3 of the external-search pipeline: turn a listing page into a structured
 * {@link ExtractedCar}.
 *
 * {@link fetchPage} retrieves the HTML; {@link extractCar} strips it to text and
 * runs ONE forced-function LLM call, then resolves make/model against the local
 * dictionary and computes a content hash (so translation can skip unchanged
 * cars). Per the price-fallback rule, a listing with no extractable price is
 * kept with `price: null` (the card shows the source link + a Support CTA) — it
 * is NOT dropped. `extractCar` returns null only when the page isn't a parseable
 * car listing at all.
 */

/** Max characters of page text sent to the LLM (token budget guard). */
const MAX_TEXT_CHARS = 12000

const EXTRACT_TOOL: OpenAI.Chat.ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'set_extracted_car',
    description:
      'Record the structured car data found on this used-car listing page. ' +
      'Only include a field when it is actually present on the page; omit anything not stated. ' +
      'If no price is shown, OMIT price_cny entirely — never guess it.',
    parameters: {
      type: 'object',
      properties: {
        make: { type: 'string', description: 'Brand, as shown (Chinese or English).' },
        model: { type: 'string', description: 'Model name, as shown.' },
        name: { type: 'string', description: 'Full original listing title.' },
        price_cny: { type: 'number', description: 'Listed price in CNY (yuan). Omit if not shown.' },
        mileage_km: { type: 'number', description: 'Mileage in km.' },
        model_year: { type: 'integer', description: 'Model year (年款), e.g. 2022.' },
        register_date: { type: 'string', description: 'Registration date (上牌), YYYY-MM or YYYY-MM-DD.' },
        displacement_l: { type: 'number', description: 'Engine displacement in litres.' },
        transmission: { type: 'string', enum: ['AT', 'MT', 'CVT', 'DCT', 'AMT'] },
        drivetrain: { type: 'string', enum: ['FWD', 'RWD', 'AWD', '4WD'] },
        powertrain: { type: 'string', enum: ['gasoline', 'diesel', 'hybrid', 'phev', 'ev'] },
        trim: { type: 'string', description: 'Trim / edition.' },
        province: { type: 'string' },
        city: { type: 'string' },
        cover_image: { type: 'string', description: 'Primary image URL.' },
        images: { type: 'array', items: { type: 'string' }, description: 'Gallery image URLs.' },
      },
    },
  },
}

const EXTRACT_SYSTEM_PROMPT =
  'You extract structured data from a single used-car listing web page. ' +
  'Call set_extracted_car exactly once using only information actually present in the page text. ' +
  'Do not invent or guess values. If the price is not shown, omit it.'

interface RawExtract {
  make?: string
  model?: string
  name?: string
  price_cny?: number
  mileage_km?: number
  model_year?: number
  register_date?: string
  displacement_l?: number
  transmission?: string
  drivetrain?: string
  powertrain?: string
  trim?: string
  province?: string
  city?: string
  cover_image?: string
  images?: string[]
}

/** Strip HTML to readable text and bound its length for the token budget. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text
}

/** Query-param keys that carry the listing id on some marketplaces. */
const ID_QUERY_PARAMS = ['infoid', 'carid', 'cid', 'id']

/** Derive the dedupe key "source:listingId" from a listing URL. */
export function deriveExternalCode(url: string, source: string): string {
  let id = ''
  try {
    const parsed = new URL(url)
    // 1. Prefer a listing id carried in a query param (e.g. che168 ?infoid=...),
    //    since the path can hold unrelated numbers (e.g. a /2023/ year segment).
    for (const key of ID_QUERY_PARAMS) {
      const v = parsed.searchParams.get(key)
      const m = v?.match(/\d{4,}/)
      if (m) {
        id = m[0]
        break
      }
    }
    // 2. Otherwise pull the longest numeric id from the path.
    if (!id) {
      const path = parsed.pathname
      const nums = path.match(/\d{4,}/g) // listing ids are long numbers
      if (nums && nums.length > 0) {
        id = nums[nums.length - 1]
      } else {
        const segs = path.split('/').filter(Boolean)
        id = segs[segs.length - 1] || ''
      }
    }
  } catch {
    id = ''
  }
  if (!id) {
    // Last resort: stable hash of the URL so the code is still deterministic.
    id = createHash('md5').update(url).digest('hex').slice(0, 12)
  }
  return `${source}:${id}`
}

/** md5 over the fields that matter for re-translation decisions. */
function computeContentHash(car: ExtractedCar): string {
  const subset = {
    externalCode: car.externalCode,
    name: car.name ?? null,
    price: car.price ?? null,
    mileage: car.mileage ?? null,
    modelYear: car.modelYear ?? null,
    displacement: car.displacement ?? null,
    transmission: car.transmission ?? null,
    drivetrain: car.drivetrain ?? null,
    powertrain: car.powertrain ?? null,
    trim: car.trim ?? null,
  }
  return createHash('md5').update(JSON.stringify(subset)).digest('hex')
}

/** Fetch a listing page's HTML. Throws on a non-OK response or after `timeoutMs`. */
export async function fetchPage(url: string, timeoutMs = 10000): Promise<string> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      // A browser-like UA reduces trivial bot blocks on public pages.
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  })
  if (!response.ok) {
    throw new Error(`Page fetch failed: ${response.status} ${response.statusText}`)
  }
  return response.text()
}

/**
 * Extract a structured car from a listing page.
 *
 * @returns the car (price may be null), or null when the page is not a
 *          parseable car listing (no make and no usable title).
 */
export async function extractCar(
  hit: ListingHit,
  html: string,
  locale: string,
  model?: string
): Promise<ExtractedCar | null> {
  const { client, model: modelName } = getChatClient(model)
  const pageText = htmlToText(html)

  const response = await client.chat.completions.create({
    model: modelName,
    messages: [
      { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
      { role: 'user', content: `Listing URL: ${hit.url}\n\nPage text:\n${pageText}` },
    ],
    tools: [EXTRACT_TOOL],
    tool_choice: { type: 'function', function: { name: 'set_extracted_car' } },
  })

  const toolCall = response.choices[0]?.message?.tool_calls?.[0]
  let raw: RawExtract = {}
  if (toolCall?.function?.arguments) {
    try {
      raw = JSON.parse(toolCall.function.arguments) as RawExtract
    } catch {
      raw = {}
    }
  }

  // Not a parseable car listing.
  if (!raw.make && !raw.name) return null

  const car: ExtractedCar = {
    externalCode: deriveExternalCode(hit.url, hit.source),
    source: hit.source,
    sourceUrl: hit.url,
    // Price fallback: null (not 0) when unextractable → card routes to Support.
    price: typeof raw.price_cny === 'number' ? raw.price_cny : null,
  }
  if (raw.make) car.make = raw.make.trim()
  if (raw.model) car.model = raw.model.trim()
  if (raw.name) car.name = raw.name.trim()
  if (typeof raw.mileage_km === 'number') car.mileage = raw.mileage_km
  if (typeof raw.model_year === 'number') car.modelYear = raw.model_year
  if (raw.register_date) car.registerDate = raw.register_date
  if (typeof raw.displacement_l === 'number') car.displacement = raw.displacement_l
  if (raw.transmission) car.transmission = raw.transmission
  if (raw.drivetrain) car.drivetrain = raw.drivetrain
  if (raw.powertrain) car.powertrain = raw.powertrain
  if (raw.trim) car.trim = raw.trim.trim()
  if (raw.province) car.provinceLabel = raw.province.trim()
  if (raw.city) car.cityLabel = raw.city.trim()
  if (raw.cover_image) car.coverImage = raw.cover_image
  if (Array.isArray(raw.images) && raw.images.length > 0) {
    car.images = raw.images.filter((u) => typeof u === 'string')
  }

  // Share canonical dictionary ids with local inventory (best-effort).
  if (car.make) {
    try {
      const ids = await resolveSearchIds(car.make, car.model)
      if (ids.brand_id !== undefined) car.brandId = ids.brand_id
      if (ids.model_id !== undefined) car.modelId = ids.model_id
    } catch {
      // ignore dictionary failures
    }
  }

  car.contentHash = computeContentHash(car)
  return car
}
