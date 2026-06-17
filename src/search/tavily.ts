import type { SearchTarget } from './searchTarget'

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

/** Marketplaces we search. Tavily `include_domains` matches subdomains too. */
export const SEARCH_DOMAINS = ['guazi.com', 'dongchedi.com', 'che168.com', 'yutangkeji.com'] as const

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

/** Build a natural-language query string from the structured target. */
export function buildQuery(target: SearchTarget): string {
  const parts: string[] = []
  if (target.make) parts.push(target.make)
  if (target.model) parts.push(target.model)
  if (target.year) parts.push(String(target.year))
  if (target.displacement) parts.push(`${target.displacement}L`)
  if (target.transmission) parts.push(target.transmission)
  if (target.drivetrain) parts.push(target.drivetrain)
  if (target.powertrain) parts.push(target.powertrain)
  if (target.trim) parts.push(target.trim)
  if (target.location) parts.push(target.location)
  // Bias toward used-car listing pages (both EN and ZH phrasings).
  parts.push('used car 二手车')
  return parts.join(' ')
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
    .map((r) => ({
      url: r.url,
      title: r.title ?? '',
      snippet: r.content ?? '',
      source: sourceFromUrl(r.url),
    }))
}
