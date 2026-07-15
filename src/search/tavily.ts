import type { SearchTarget } from './searchTarget'
import { isBlockedUrl } from './blockedDomains'

/**
 * Step 2 of the external-search pipeline: web search via Tavily, scoped to the
 * target marketplaces. Returns ranked listing URLs that step 3 (extraction)
 * then fetches and parses.
 *
 * This module does NOT scrape — it asks Tavily for ranked result URLs only.
 * Requires TAVILY_API_KEY; without it, {@link searchListings} throws
 * {@link TavilyNotConfiguredError} so the pipeline can route the user to Support.
 */

const TAVILY_ENDPOINT = 'https://api.tavily.com/search'

/**
 * Marketplaces we search. Tavily `include_domains` matches subdomains too.
 * Sites we deliberately exclude (e.g. guazi.com) live in `blockedDomains.ts`
 * so both the Tavily filter and the carstat mapper drop them uniformly.
 */
export const SEARCH_DOMAINS = ['dongchedi.com', 'che168.com', 'yutangkeji.com'] as const

export interface ListingHit {
  url: string
  title: string
  snippet: string
  /** Origin marketplace inferred from the URL host (e.g. "guazi", "dongchedi"). */
  source: string
}

export interface TavilyOptions {
  maxResults?: number
  searchDepth?: 'basic' | 'advanced'
  /** Override domains (defaults to {@link SEARCH_DOMAINS}). */
  includeDomains?: readonly string[]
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
  if (make) parts.push(make)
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
  for (const d of SEARCH_DOMAINS) {
    const bare = d.replace(/\.[a-z]+$/, '') // "guazi.com" → "guazi"
    if (host.includes(bare)) return bare
  }
  return host.replace(/^www\./, '')
}

interface TavilyResult {
  title?: string
  url?: string
  content?: string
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
    include_domains: [...(opts.includeDomains ?? SEARCH_DOMAINS)],
    max_results: opts.maxResults ?? 10,
  }

  const response = await fetch(TAVILY_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    throw new Error(`Tavily search failed: ${response.status} ${response.statusText}`)
  }

  const data = (await response.json()) as TavilyResponse
  const results = data.results ?? []

  return results
    .filter((r): r is TavilyResult & { url: string } => typeof r.url === 'string' && r.url.length > 0)
    // Keep only plausible car-detail pages on the Chinese marketplaces —
    // skip forum/article/search results, English/export mirrors, and any
    // sites on the shared blocklist (e.g. guazi.com).
    .filter((r) => isListingUrl(r.url) && isChineseListing(r.url) && !isBlockedUrl(r.url))
    .map((r) => ({
      url: r.url,
      title: r.title ?? '',
      snippet: r.content ?? '',
      source: sourceFromUrl(r.url),
    }))
}
