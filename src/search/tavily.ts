import type { SearchTarget } from './searchTarget'
import { BLOCKED_DOMAINS, MIRRORED_DOMAINS, isBlockedUrl, isMirroredUrl } from './blockedDomains'

/**
 * Web tier of the AI search: Tavily, scoped to Chinese used-car marketplaces
 * that are NOT in the local carstat mirror. Returns ranked listing URLs that
 * extraction then fetches and parses.
 *
 * This module does NOT scrape — it asks Tavily for ranked result URLs only.
 * Requires TAVILY_API_KEY; without it, {@link searchListings} throws
 * {@link TavilyNotConfiguredError}.
 */

const TAVILY_ENDPOINT = 'https://api.tavily.com/search'

/**
 * Marketplaces the web tier searches. Tavily `include_domains` matches
 * subdomains too (bj.58.com, m.xin.com, ...). Mirrored sites (dongchedi,
 * che168, SeekAuto) and blocked sites (guazi) live in `blockedDomains.ts` and
 * are excluded both in the Tavily request and when filtering results.
 * Override with WEB_SEARCH_DOMAINS (comma-separated).
 */
export const SEARCH_DOMAINS = [
  'taoche.com', // 淘车 (Yiche)
  'xin.com', // 优信二手车
  'renrenche.com', // 人人车
  '58.com', // 58同城二手车
  'iautos.cn', // 第一车网
  'hx2car.com', // 华夏二手车
  '273.cn', // 273二手车
] as const

/** Domains from WEB_SEARCH_DOMAINS, else {@link SEARCH_DOMAINS}; mirrored/blocked sites are always dropped. */
export function webSearchDomains(): string[] {
  const fromEnv = (process.env.WEB_SEARCH_DOMAINS ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)
  const domains = fromEnv.length > 0 ? fromEnv : [...SEARCH_DOMAINS]
  return domains.filter((d) => !isMirroredUrl(`https://${d}`) && !isBlockedUrl(`https://${d}`))
}

export interface ListingHit {
  url: string
  title: string
  snippet: string
  /** Origin marketplace inferred from the URL host (e.g. "iautos", "58"). */
  source: string
  /** Page content as markdown (links preserved), when requested via `includeRawContent`. */
  rawContent?: string
}

export interface TavilyOptions {
  maxResults?: number
  searchDepth?: 'basic' | 'advanced'
  /** Override domains (defaults to {@link webSearchDomains}). */
  includeDomains?: readonly string[]
  /** Abort the Tavily request after this many ms. Default 15000. */
  timeoutMs?: number
  /** Ask Tavily for each page's content (markdown), so we needn't fetch pages ourselves. */
  includeRawContent?: boolean
}

export class TavilyNotConfiguredError extends Error {
  constructor() {
    super('TAVILY_API_KEY is not configured')
    this.name = 'TavilyNotConfiguredError'
  }
}

/**
 * Build a natural-language query string from the structured target.
 *
 * Prefers the canonical Chinese make/model (resolved from the dictionary) when
 * available: an all-Chinese query makes Tavily rank the real Chinese
 * marketplaces (www.guazi.com, che168, dongchedi) instead of the thin English
 * export mirrors (en.guazi.com) that an English query surfaces.
 */
export function buildQuery(target: SearchTarget): string {
  const make = target.makeZh ?? target.make
  const model = target.modelZh ?? target.model
  const usingChinese = Boolean(target.makeZh || target.modelZh)

  const parts: string[] = []
  // Series names are often brand-prefixed ("宝马X5"); don't repeat the brand.
  if (make && !(model && model.startsWith(make))) parts.push(make)
  if (model) parts.push(model)
  if (target.year) parts.push(String(target.year))
  if (target.displacement) parts.push(`${target.displacement}L`)
  if (target.transmission) parts.push(target.transmission)
  if (target.drivetrain) parts.push(target.drivetrain)
  if (target.powertrain) parts.push(target.powertrain)
  if (target.trim) parts.push(target.trim)
  if (target.location) parts.push(target.location)
  // Used-car bias. Keep it Chinese-only when we have a Chinese make/model so
  // Tavily stays on the Chinese sites; otherwise include both phrasings.
  parts.push(usingChinese ? '二手车' : 'used car 二手车')
  return parts.join(' ')
}

/**
 * Path fragments that signal a NON-listing page: forum/UGC threads, editorial
 * articles, videos, Q&A, reviews, help/about. Tavily happily ranks these (e.g.
 * `dongchedi.com/tag/ugc/11215344` is a brake-noise discussion, not a car for
 * sale), so we drop them before attempting extraction.
 */
const NON_LISTING_PATTERNS = [
  '/ugc/',
  '/tag/',
  '/pgc/', // 专业生产内容 (editorial)
  '/community',
  '/forum',
  '/topic/',
  '/article',
  '/news',
  '/video',
  '/live',
  '/zhibo', // 直播 (livestream)
  '/wenda', // 问答 (Q&A)
  '/word/',
  '/koubei', // 口碑 (owner reviews)
  '/review',
  '/user/', // author / dealer profile pages
  '/help',
  '/about',
  '/search',
] as const

/**
 * Query-param keys that mark a search/filter RESULT page (many cars or none),
 * as opposed to a single car-detail page — e.g. Guazi's
 * `?brandId=1198&price=0,2000&page=1`. che168's detail `?infoid=` is NOT here,
 * so detail pages with an id param still pass.
 */
const SEARCH_QUERY_KEYS = ['brandid', 'seriesid', 'price', 'minprice', 'maxprice', 'page', 'sort'] as const

/**
 * English/export mirror host labels and path prefixes. We want the Chinese
 * marketplaces (deep inventory) only — `en.guazi.com` / `global.che168.com`
 * are thin export portals that often return zero stock. Restricting to the
 * Chinese sites keeps results real (extraction handles Chinese page text).
 */
const NON_CHINESE_HOST_LABELS = ['en', 'global', 'intl', 'international', 'eng']
const NON_CHINESE_PATH_PREFIXES = ['/en/', '/en-', '/global/', '/intl/']

/**
 * Is this URL on a Chinese marketplace site (not an English/export mirror)?
 */
export function isChineseListing(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  const firstLabel = parsed.hostname.toLowerCase().split('.')[0]
  if (NON_CHINESE_HOST_LABELS.includes(firstLabel)) return false
  const path = parsed.pathname.toLowerCase()
  if (NON_CHINESE_PATH_PREFIXES.some((p) => path.startsWith(p))) return false
  return true
}

/**
 * Is this URL plausibly a single car-detail/listing page (vs. a forum thread,
 * article, or search-results page)? Conservative: rejects only clearly-bad
 * shapes so we don't drop real listings we haven't catalogued.
 */
export function isListingUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  const path = parsed.pathname.toLowerCase()
  // Reject site homepages / section roots — not a single car.
  if (path === '' || path === '/') return false
  if (NON_LISTING_PATTERNS.some((p) => path.includes(p))) return false
  for (const key of parsed.searchParams.keys()) {
    if ((SEARCH_QUERY_KEYS as readonly string[]).includes(key.toLowerCase())) return false
  }
  return true
}

/** Infer the marketplace name from a result URL's host. */
function sourceFromUrl(url: string): string {
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return 'unknown'
  }
  for (const d of webSearchDomains()) {
    const bare = d.replace(/\.[a-z]+$/, '') // "taoche.com" → "taoche"
    if (host.includes(bare)) return bare
  }
  return host.replace(/^www\./, '')
}

interface TavilyResult {
  title?: string
  url?: string
  content?: string
  raw_content?: string | null
}

interface TavilyResponse {
  results?: TavilyResult[]
}

/**
 * Search the configured marketplaces for listings matching the target.
 *
 * @throws {TavilyNotConfiguredError} when TAVILY_API_KEY is unset.
 * @throws {Error} on a non-OK HTTP response.
 */
export async function searchListings(
  target: SearchTarget,
  opts: TavilyOptions = {}
): Promise<ListingHit[]> {
  const apiKey = process.env.TAVILY_API_KEY
  if (!apiKey) throw new TavilyNotConfiguredError()

  const body = {
    api_key: apiKey,
    query: buildQuery(target),
    search_depth: opts.searchDepth ?? 'advanced',
    include_domains: [...(opts.includeDomains ?? webSearchDomains())],
    exclude_domains: [...MIRRORED_DOMAINS, ...BLOCKED_DOMAINS],
    max_results: opts.maxResults ?? 10,
    ...(opts.includeRawContent ? { include_raw_content: 'markdown' } : {}),
  }

  const response = await fetch(TAVILY_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
  })

  if (!response.ok) {
    throw new Error(`Tavily search failed: ${response.status} ${response.statusText}`)
  }

  const data = (await response.json()) as TavilyResponse
  const results = data.results ?? []

  return results
    .filter((r): r is TavilyResult & { url: string } => typeof r.url === 'string' && r.url.length > 0)
    // Keep only plausible car-detail pages on the Chinese marketplaces —
    // skip forum/article/search results, English/export mirrors, blocked
    // sites (guazi) and sites the local mirror already covers.
    .filter(
      (r) =>
        isListingUrl(r.url) && isChineseListing(r.url) && !isBlockedUrl(r.url) && !isMirroredUrl(r.url)
    )
    .map((r) => ({
      url: r.url,
      title: r.title ?? '',
      snippet: r.content ?? '',
      source: sourceFromUrl(r.url),
      ...(r.raw_content ? { rawContent: r.raw_content } : {}),
    }))
}
