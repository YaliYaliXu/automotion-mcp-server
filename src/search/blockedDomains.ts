/**
 * Origin sites we deliberately DO NOT surface, regardless of which data source
 * they arrived from. Consulted by:
 *   - carstat mapper (drops listings whose external.domain.name matches)
 *   - Tavily searchListings filter (drops result URLs whose host matches)
 *
 * Match is a case-insensitive substring on the host — "guazi.com" matches
 * www.guazi.com, en.guazi.com, m.guazi.com, etc.
 */
export const BLOCKED_DOMAINS = ['guazi.com'] as const

export function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase()
  return BLOCKED_DOMAINS.some((d) => h.includes(d))
}

export function isBlockedUrl(url: string): boolean {
  try {
    return isBlockedHost(new URL(url).hostname)
  } catch {
    return false
  }
}
