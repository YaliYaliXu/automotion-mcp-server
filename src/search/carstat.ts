import type { SearchTarget } from './searchTarget'
import type { ExtractedCar } from './types'
import { isBlockedHost } from './blockedDomains'

/**
 * External-search data source: carstat.dev.
 *
 * A third-party aggregator that indexes Chinese used-car marketplaces
 * (dongchedi.com, m.che168.com, seekauto.com upcoming) and serves fully
 * structured JSON. Compared to the Tavily → fetchPage → extractCar path,
 * this skips HTML parsing entirely — the response already carries brand,
 * model, year, price+currency, mileage, images, and multilingual titles.
 *
 * Requires CARSTAT_API_KEY. Free-text `query=` is the ONLY server-side
 * filter that actually works — brands[]/years[]/archived/domains[] all
 * validate schema but silently ignore the value, so we post-filter here.
 */

const CARSTAT_ENDPOINT = 'https://api.carstat.dev/search'

export class CarstatNotConfiguredError extends Error {
  constructor() {
    super('CARSTAT_API_KEY is not configured')
    this.name = 'CarstatNotConfiguredError'
  }
}

export interface CarstatOptions {
  /**
   * Hard cap on returned cars after mapping (safety upper bound). Optional —
   * paginate() would otherwise consume everything up to {@link maxPages}.
   */
  maxResults?: number
  /**
   * How many carstat pages to fetch sequentially. Each page ~51 cars, so 10
   * pages ≈ 510 raw cars — enough to surface deep matches for specific
   * queries like "BMW X5" (where real X5s are sparse, ~3 per 51 rows).
   * Default 10.
   */
  maxPages?: number
}

/**
 * Build the free-text query for /search. English make/model works far better
 * than Chinese in practice: "BMW X5" returned 49/51 BMWs, whereas
 * "丰田 威兰达" returned a fuzzy Honda/Huawei mix. So prefer the English
 * name and fall back to Chinese only when English is absent.
 */
export function buildCarstatQuery(target: SearchTarget): string {
  const make = target.make ?? target.makeZh
  const model = target.model ?? target.modelZh
  return [make, model].filter(Boolean).join(' ').trim()
}

// ─── Enum maps: carstat's names → our SearchTarget vocabulary ──────────────
// scoreCar matches these against target.transmission/drivetrain/powertrain,
// so the strings MUST equal what the parser stores (AT/MT/CVT/DCT/AMT, etc.).

export const TRANSMISSION_MAP: Record<string, string> = {
  automatic: 'AT',
  manual: 'MT',
  variator: 'CVT',
  robot: 'DCT',
  amt: 'AMT',
}

export const POWERTRAIN_MAP: Record<string, string> = {
  gasoline: 'gasoline',
  diesel: 'diesel',
  hybrid: 'hybrid',
  plug_in_hybrid: 'phev',
  electric: 'ev',
}

export const DRIVETRAIN_MAP: Record<string, string> = {
  front: 'FWD',
  rear: 'RWD',
  all: 'AWD',
  full: '4WD',
}

// ─── carstat response shape (only fields we consume) ──────────────────────

interface CarstatDomain {
  id?: number
  name?: string
}
interface CarstatImage {
  downloaded?: string
  original?: string
  preview?: string
}
interface CarstatListing {
  external?: { id?: string; domain?: CarstatDomain; url?: string }
  archived?: boolean
  title?: Record<string, string | undefined>
  odometer?: number
  price?: { price?: number; currency?: { name?: string } }
  images?: CarstatImage[]
  last_seen_at?: string
}
interface CarstatCar {
  id: string
  year?: number
  month?: number
  brand?: { id?: number; name?: string }
  model?: { id?: number; name?: string }
  engine_volume?: number // cc
  transmission?: { name?: string }
  fuel?: { name?: string }
  drive_wheels?: { name?: string }
  badge?: string
  listings?: CarstatListing[]
}
interface CarstatResponse {
  data?: CarstatCar[]
  meta?: {
    current_page?: number
    last_page?: number
    per_page?: number
    total?: number
  }
}

/**
 * Choose the primary listing for a car card: drop archived + blocked-domain
 * listings, then prefer the most recently seen. One physical car can appear
 * on both dongchedi and che168; we surface the freshest live one.
 */
function pickPrimaryListing(listings: CarstatListing[] | undefined): CarstatListing | null {
  if (!listings?.length) return null
  const live = listings.filter((l) => {
    if (l.archived) return false
    const host = l.external?.domain?.name ?? ''
    return host !== '' && !isBlockedHost(host)
  })
  if (live.length === 0) return null
  return [...live].sort((a, b) => (b.last_seen_at ?? '').localeCompare(a.last_seen_at ?? ''))[0]
}

/** Normalize a source domain for display: "m.che168.com" → "che168", "dongchedi.com" → "dongchedi". */
function normalizeSource(host: string): string {
  return host
    .toLowerCase()
    .replace(/^m\./, '')
    .replace(/\.[a-z]+$/, '')
}

/**
 * Map one carstat car → one ExtractedCar. Returns null when no live+allowed
 * listing survives filtering.
 */
export function mapCarstatCar(c: CarstatCar, locale: string): ExtractedCar | null {
  const primary = pickPrimaryListing(c.listings)
  if (!primary?.external?.url) return null

  const title = primary.title ?? {}
  const localizedName =
    title[locale] ??
    title.en ??
    title.zh ??
    [c.brand?.name, c.model?.name].filter(Boolean).join(' ')

  const host = primary.external.domain?.name ?? ''
  const images = (primary.images ?? [])
    .map((i) => i.downloaded ?? i.original ?? i.preview)
    .filter((u): u is string => !!u)

  return {
    externalCode: `${normalizeSource(host)}:${primary.external.id ?? c.id}`,
    source: normalizeSource(host),
    sourceUrl: primary.external.url,
    make: c.brand?.name,
    model: c.model?.name,
    name: localizedName || undefined,
    price: primary.price?.price ?? null,
    mileage: primary.odometer,
    modelYear: c.year,
    displacement: c.engine_volume ? c.engine_volume / 1000 : undefined,
    transmission: c.transmission?.name ? TRANSMISSION_MAP[c.transmission.name] : undefined,
    powertrain: c.fuel?.name ? POWERTRAIN_MAP[c.fuel.name] : undefined,
    drivetrain: c.drive_wheels?.name ? DRIVETRAIN_MAP[c.drive_wheels.name] : undefined,
    trim: c.badge,
    coverImage: images[0],
    images: images.length > 0 ? images : undefined,
  }
}

/**
 * Query carstat across multiple pages and return live, non-blocked cars mapped
 * to ExtractedCar. Sequential pagination — page 1, then 2, then 3, etc. —
 * stopping when carstat reports we're past the last page or when maxPages is
 * hit. carstat's /search uses Laravel page-based pagination with
 * meta.current_page / meta.last_page (not scroll_id).
 *
 * @throws {CarstatNotConfiguredError} when CARSTAT_API_KEY is unset.
 * @throws {Error} on a non-OK HTTP response for page 1. Later-page failures
 *   are tolerated — partial results are returned.
 */
export async function searchCarstat(
  target: SearchTarget,
  opts: CarstatOptions = {}
): Promise<ExtractedCar[]> {
  const apiKey = process.env.CARSTAT_API_KEY
  if (!apiKey) throw new CarstatNotConfiguredError()

  const query = buildCarstatQuery(target)
  const maxPages = opts.maxPages ?? 10
  const maxResults = opts.maxResults ?? Infinity

  const out: ExtractedCar[] = []

  for (let page = 1; page <= maxPages; page++) {
    const url = new URL(CARSTAT_ENDPOINT)
    url.searchParams.set('api_key', apiKey)
    url.searchParams.set('query', query)
    url.searchParams.set('page', String(page))

    const response = await fetch(url.toString())
    if (!response.ok) {
      if (page === 1) {
        throw new Error(`carstat search failed: ${response.status} ${response.statusText}`)
      }
      // Later-page failure — keep whatever we already collected.
      break
    }

    const data = (await response.json()) as CarstatResponse
    const rows = data.data ?? []
    if (rows.length === 0) break

    for (const row of rows) {
      const car = mapCarstatCar(row, target.locale)
      if (car) out.push(car)
      if (out.length >= maxResults) return out
    }

    // Stop if carstat says this was the last page.
    const cur = data.meta?.current_page
    const last = data.meta?.last_page
    if (cur !== undefined && last !== undefined && cur >= last) break
  }

  return out
}
