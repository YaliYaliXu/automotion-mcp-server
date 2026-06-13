/**
 * Reads the shared translation glossary served by the Java backend.
 *
 * The backend owns `am_translation_glossary` (seeded from the legacy in-code
 * dictionary, then authoritative) and exposes it at:
 *
 *   GET {BASE}/internal/glossary?locale=en  → ApiResponse<Map<source, target>>
 *
 * We fetch the canonical CN→target term map and feed it to {@link translateCar}
 * as an authoritative reference so external-search translations stay consistent
 * with the rest of the catalog (e.g. 自动挡 → "Automatic").
 *
 * Auth mirrors persistClient: when INTERNAL_API_KEY is set it travels as the
 * `X-Internal-Token` header; when unset the header is omitted (backend guard is
 * disabled in local dev).
 *
 * This is a soft dependency: every failure path resolves to an empty map so the
 * translator simply proceeds without glossary hints — never blocking a search.
 */

/** Default backend base URL (Spring context-path is `/api`). */
const DEFAULT_BASE_URL = 'http://localhost:8080/api'

const INTERNAL_TOKEN_HEADER = 'X-Internal-Token'

/** Cache lifetime for a fetched glossary, in milliseconds (10 minutes). */
const CACHE_TTL_MS = 10 * 60 * 1000

interface ApiResponse<T> {
  code: number
  message: string
  data?: T
  timestamp?: string
}

interface CacheEntry {
  expiresAt: number
  glossary: Record<string, string>
}

const cache = new Map<string, CacheEntry>()

function baseUrl(): string {
  return (process.env.BACKEND_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '')
}

function headers(): Record<string, string> {
  const h: Record<string, string> = {}
  const token = process.env.INTERNAL_API_KEY
  if (token) h[INTERNAL_TOKEN_HEADER] = token
  return h
}

/**
 * Fetch the CN→target glossary for a locale. Cached in-memory with a short TTL.
 * Any failure (network, non-200, bad payload) resolves to an empty map.
 */
export async function fetchGlossary(locale: string): Promise<Record<string, string>> {
  const now = Date.now()
  const hit = cache.get(locale)
  if (hit && hit.expiresAt > now) return hit.glossary

  let glossary: Record<string, string> = {}
  try {
    const params = new URLSearchParams({ locale })
    const response = await fetch(`${baseUrl()}/internal/glossary?${params.toString()}`, {
      method: 'GET',
      headers: headers(),
    })
    if (response.ok) {
      const body = (await response.json()) as ApiResponse<Record<string, string>>
      if (body.code === 200 && body.data && typeof body.data === 'object') {
        glossary = body.data
      }
    }
  } catch {
    // Soft dependency — swallow and fall back to an empty glossary.
    glossary = {}
  }

  cache.set(locale, { expiresAt: now + CACHE_TTL_MS, glossary })
  return glossary
}

/** Clear the in-memory glossary cache (used by tests). */
export function clearGlossaryCache(): void {
  cache.clear()
}
