import OpenAI from 'openai'
import { getChatClient } from '../chat/providers'
import { deriveExternalCode } from './extract'
import type { ListingHit } from './tavily'
import type { SearchTarget } from './searchTarget'
import type { ExtractedCar } from './types'

/**
 * Web-tier extraction: turn one marketplace page (as Tavily markdown) into the
 * cars listed on it.
 *
 * Search engines index result/list pages far more than single-car pages, and
 * those list pages already carry, per car, a detail link + title + year +
 * mileage + price + photo:
 *
 * - Sites whose list layout we know ({@link DETAIL_URL_PATTERNS}) are parsed
 *   deterministically — instant, and every URL is a real link on the page.
 * - Other sites fall back to one LLM call per page. Every URL it returns must
 *   appear verbatim on the page; anything else is treated as hallucinated.
 */

/** Max characters of page markdown sent to the LLM (token budget guard). */
const MAX_CONTENT_CHARS = 12000

/** Max cars per page. LLM output tokens dominate latency, so keep this modest. */
const MAX_CARS_PER_PAGE = 15

/** Give up on an LLM page after this long; the other pages' cars still return. */
const PAGE_TIMEOUT_MS = parseInt(process.env.WEB_PAGE_TIMEOUT_MS || '', 10) || 15000

/** Bot-wall / captcha pages (renrenche serves these to crawlers): nothing to extract. */
const BLOCKED_PAGE = /验证码|安全验证|访问验证|captcha|verify you are human/i

/** Single-car URL shapes for sites where we know them. */
const DETAIL_URL_PATTERNS: [string, RegExp][] = [
  ['iautos.cn', /\/usedcar-\d+\.html/],
  ['58.com', /\/ershouche\/\d+x\.shtml/],
]

/** "m.iautos.cn" → "iautos.cn", "wh.58.com" → "58.com". */
function siteOf(host: string): string {
  return host.toLowerCase().split('.').slice(-2).join('.')
}

function detailPatternFor(pageUrl: string): RegExp | undefined {
  try {
    const site = siteOf(new URL(pageUrl).hostname)
    return DETAIL_URL_PATTERNS.find(([s]) => s === site)?.[1]
  } catch {
    return undefined
  }
}

/** Resolve protocol-relative / relative links against the page URL. */
function absolutize(url: string, pageUrl: string): string | null {
  try {
    return new URL(url, pageUrl).toString()
  } catch {
    return null
  }
}

/** Does the page actually contain this link (in any of its written forms)? */
function pageContains(content: string, absolute: string): boolean {
  const noProto = absolute.replace(/^https?:/, '')
  return content.includes(absolute) || content.includes(noProto) || content.includes(noProto.replace(/^\/\//, ''))
}

/**
 * Accept a car URL only if it's on the page's site, written on the page (or
 * is the page itself) and, for known sites, shaped like a single-car page.
 */
export function acceptListingUrl(rawUrl: string, page: Pick<ListingHit, 'url' | 'rawContent'>): string | null {
  const url = absolutize(rawUrl, page.url)
  if (!url) return null
  let parsed: URL
  let pageHost: string
  try {
    parsed = new URL(url)
    pageHost = new URL(page.url).hostname
  } catch {
    return null
  }
  if (siteOf(parsed.hostname) !== siteOf(pageHost)) return null
  const pattern = detailPatternFor(page.url)
  if (pattern && !pattern.test(parsed.pathname)) return null
  if (url !== page.url && !pageContains(page.rawContent ?? '', url)) return null
  if (url === page.url && !pattern) return null // unknown site: the page itself is likely a list
  return url
}

/** Prefix the brand/model when a list item's title omits them ("2022款 3.0T 尊享型"). */
function fullName(name: string | undefined, make?: string, model?: string): string | undefined {
  if (!name) return [make, model].filter(Boolean).join(' ') || undefined
  const lower = name.toLowerCase()
  if (!model || lower.includes(model.toLowerCase())) return name
  const brandInModel = !!make && model.toLowerCase().startsWith(make.toLowerCase()) // "宝马X5"
  const missing = [brandInModel ? undefined : make, model].filter(
    (p): p is string => !!p && !lower.includes(p.toLowerCase())
  )
  return [...missing, name].join(' ')
}

function mentions(text: string, values: (string | undefined)[]): boolean {
  const t = text.toLowerCase().replace(/\s+/g, '')
  return values.some((v) => !!v && t.includes(v.toLowerCase().replace(/\s+/g, '')))
}

/**
 * Items on a brand/model-filtered page often omit the brand/model from their
 * title. When the page title names the target, credit those items with it so
 * the make/model gate can judge them.
 */
function inheritPageModel(car: ExtractedCar, page: ListingHit, target: SearchTarget): void {
  const makes = [target.make, target.makeZh, target.makeEn]
  const models = [target.model, target.modelZh, target.modelEn]
  const name = car.name ?? ''
  if (mentions(name, models)) return
  if (!mentions(page.title, makes) || (target.model && !mentions(page.title, models))) return
  car.make ??= target.makeZh ?? target.make
  car.model ??= target.modelZh ?? target.model
  car.name = fullName(car.name, car.make, car.model)
}

// ─── Deterministic parser for known list layouts ──────────────────────────

const WAN = 10000

function wan(value: string | undefined): number | undefined {
  const n = value ? parseFloat(value) : NaN
  return Number.isFinite(n) ? Math.round(n * WAN) : undefined
}

/**
 * Parse one markdown list item (`* [![](img) …](detailUrl) …`) into a car.
 * Handles iautos (`###### 2022款 3.0T …  *2021*年 *4*万公里 ￥44.98万`) and
 * 58 (`宝马 X5(进口) 2011款 …  ￥1.58万 武汉  上牌 2011/12 里程 12万公里`).
 */
function parseItem(block: string, page: ListingHit, pattern: RegExp): ExtractedCar | null {
  const links = [...block.matchAll(/\]\(([^)\s]+)\s*\)/g)].map((m) => m[1])
  const href = links.find((l) => pattern.test(l))
  const url = href ? acceptListingUrl(href, page) : null
  if (!url) return null

  const text = block.replace(/\*/g, '')
  const lines = text
    .split('\n')
    .map((l) => l.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/^[\s[\-]+/, '').trim())
    .filter(Boolean)
  const heading = lines.find((l) => /^#+\s/.test(l))?.replace(/^#+\s*/, '').replace(/\]\(.*$/, '')
  const title = heading ?? lines.find((l) => /\d{4}款/.test(l) && l.length <= 60 && !l.includes(']('))
  if (!title) return null

  const car: ExtractedCar = {
    externalCode: deriveExternalCode(url, page.source),
    source: page.source,
    sourceUrl: url,
    name: title,
    price: wan(text.match(/￥\s*([\d.]+)\s*万/)?.[1]) ?? null,
  }
  const year = title.match(/(\d{4})款/)?.[1]
  if (year) car.modelYear = parseInt(year, 10)
  const disp = title.match(/(\d\.\d)\s*[TL]\b/i)?.[1]
  if (disp) car.displacement = parseFloat(disp)

  // The structured field follows any free-text description that also mentions mileage, so take the last.
  const mileage =
    [...text.matchAll(/里程\s*([\d.]+)\s*万公里/g)].pop()?.[1] ?? [...text.matchAll(/([\d.]+)\s*万公里/g)].pop()?.[1]
  car.mileage = wan(mileage)
  const registered = text.match(/上牌\s*(\d{4}(?:[/-]\d{1,2})?)/)?.[1] ?? text.match(/(\d{4})\s*年\s*[\d.]+\s*万公里/)?.[1]
  if (registered) car.registerDate = registered.replace('/', '-')
  const city = text.match(/￥\s*[\d.]+\s*万\s+([一-鿿]{2,5})/)?.[1]
  if (city) car.cityLabel = city

  const image = block.match(/!\[[^\]]*\]\(([^)\s]+)\)/)?.[1]
  const imageUrl = image && !/noimg|placeholder|data:/i.test(image) ? absolutize(image, page.url) : null
  if (imageUrl) {
    car.coverImage = imageUrl
    car.images = [imageUrl]
  }
  if (car.mileage === undefined) delete car.mileage
  return car
}

/** Parse every list item on a known-layout page. */
export function parseKnownListings(page: ListingHit, target: SearchTarget): ExtractedCar[] {
  const pattern = detailPatternFor(page.url)
  const content = page.rawContent ?? ''
  if (!pattern || !content) return []

  const seen = new Set<string>()
  const cars: ExtractedCar[] = []
  for (const block of content.split(/\n(?=\s*[*-] \[)/)) {
    if (!pattern.test(block)) continue
    const car = parseItem(block, page, pattern)
    if (!car || seen.has(car.sourceUrl)) continue
    seen.add(car.sourceUrl)
    inheritPageModel(car, page, target)
    cars.push(car)
  }
  return cars
}

// ─── LLM fallback for other sites ─────────────────────────────────────────

const EXTRACT_TOOL: OpenAI.Chat.ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'set_listings',
    description:
      'Record every individual used car for sale listed on this page, each with its own link. ' +
      'Only include fields actually shown for that car; omit anything not stated.',
    parameters: {
      type: 'object',
      properties: {
        cars: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', description: "The car's own detail-page link, copied exactly from the page." },
              make: { type: 'string', description: 'Brand. Use the page-level brand if the item omits it.' },
              model: { type: 'string', description: 'Model. Use the page-level model if the item omits it.' },
              name: { type: 'string', description: 'Listing title as shown, e.g. "宝马X5 2022款 3.0T 尊享型M运动套装".' },
              price_cny: { type: 'number', description: 'Price in yuan: "44.98万" → 449800. Omit if not shown.' },
              mileage_km: { type: 'number', description: 'Mileage in km: "4万公里" → 40000.' },
              model_year: { type: 'integer', description: 'Model year (年款), e.g. "2022款" → 2022.' },
              register_date: { type: 'string', description: 'Registration year/date (上牌), e.g. "2021年" → "2021".' },
              powertrain: { type: 'string', enum: ['gasoline', 'diesel', 'hybrid', 'phev', 'ev'] },
              city: { type: 'string' },
              cover_image: { type: 'string', description: "The car's photo URL, copied exactly from the page." },
            },
            required: ['url'],
          },
        },
      },
      required: ['cars'],
    },
  },
}

const EXTRACT_SYSTEM_PROMPT =
  'You extract used cars for sale from one marketplace web page given as markdown. ' +
  `Call set_listings exactly once with at most ${MAX_CARS_PER_PAGE} cars, preferring those matching what the shopper wants. ` +
  'Include only individual cars that have their own link on the page — ' +
  'never navigation, filter, dealer or category links. Copy URLs exactly. Do not invent or guess values.'

interface RawListing {
  url?: string
  make?: string
  model?: string
  name?: string
  price_cny?: number
  mileage_km?: number
  model_year?: number
  register_date?: string
  powertrain?: string
  city?: string
  cover_image?: string
}

function describeTarget(target: SearchTarget): string {
  const make = [target.make, target.makeZh, target.makeEn].filter(Boolean).join(' / ')
  const model = [target.model, target.modelZh, target.modelEn].filter(Boolean).join(' / ')
  return [make, model].filter(Boolean).join(' ')
}

async function extractWithLlm(page: ListingHit, target: SearchTarget, model?: string): Promise<ExtractedCar[]> {
  const content = page.rawContent ?? ''
  const { client, model: modelName } = getChatClient(model)
  const response = await client.chat.completions.create(
    {
      model: modelName,
      messages: [
        { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
        {
          role: 'user',
          content:
            `The shopper is looking for: ${describeTarget(target)}\n` +
            `Page URL: ${page.url}\nPage title: ${page.title}\n\n` +
            `Page content (markdown):\n${content.slice(0, MAX_CONTENT_CHARS)}`,
        },
      ],
      tools: [EXTRACT_TOOL],
      tool_choice: { type: 'function', function: { name: 'set_listings' } },
    },
    { timeout: PAGE_TIMEOUT_MS, maxRetries: 0 }
  )

  const args = response.choices[0]?.message?.tool_calls?.[0]?.function?.arguments
  let raws: RawListing[] = []
  try {
    const parsed = args ? JSON.parse(args) : {}
    raws = Array.isArray(parsed.cars) ? parsed.cars : []
  } catch {
    return []
  }

  const seen = new Set<string>()
  const cars: ExtractedCar[] = []
  for (const raw of raws) {
    if (cars.length >= MAX_CARS_PER_PAGE) break
    if (typeof raw.url !== 'string') continue
    const url = acceptListingUrl(raw.url, page)
    if (!url || seen.has(url)) continue
    if (!raw.make && !raw.name) continue
    seen.add(url)

    const car: ExtractedCar = {
      externalCode: deriveExternalCode(url, page.source),
      source: page.source,
      sourceUrl: url,
      price: typeof raw.price_cny === 'number' && raw.price_cny > 0 ? raw.price_cny : null,
    }
    if (raw.make) car.make = raw.make.trim()
    if (raw.model) car.model = raw.model.trim()
    car.name = fullName(raw.name?.trim(), car.make, car.model)
    if (typeof raw.mileage_km === 'number') car.mileage = raw.mileage_km
    if (typeof raw.model_year === 'number') car.modelYear = raw.model_year
    if (raw.register_date) car.registerDate = raw.register_date
    if (raw.powertrain) car.powertrain = raw.powertrain
    if (raw.city) car.cityLabel = raw.city.trim()
    const image = raw.cover_image ? absolutize(raw.cover_image, page.url) : null
    if (image && pageContains(content, image)) {
      car.coverImage = image
      car.images = [image]
    }
    cars.push(car)
  }
  return cars
}

/**
 * Extract the cars listed on one page: deterministic parse for known
 * layouts, LLM fallback otherwise.
 *
 * @returns validated cars (possibly empty).
 */
export async function extractListings(
  page: ListingHit,
  target: SearchTarget,
  model?: string
): Promise<ExtractedCar[]> {
  const content = page.rawContent ?? ''
  if (!content.trim()) return []
  if (detailPatternFor(page.url)) return parseKnownListings(page, target)
  if (BLOCKED_PAGE.test(content.slice(0, 3000))) return []
  return extractWithLlm(page, target, model)
}
