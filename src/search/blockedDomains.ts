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

/**
 * Sites already mirrored into am_carstat_* by the backend's carstat sync
 * (dongchedi, che168 — autohome's used-car arm — and SeekAuto / Jinyutang).
 * The local tier serves these; the web tier skips them so it only adds
 * inventory we don't already hold.
 */
export const MIRRORED_DOMAINS = [
  'dongchedi.com',
  'che168.com',
  'autohome.com.cn',
  'seekauto.com',
  'jytche.com',
  'jinyutang.com',
  'yutangkeji.com',
] as const

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname
  } catch {
    return null
  }
}

export function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase()
  return BLOCKED_DOMAINS.some((d) => h.includes(d))
}

export function isBlockedUrl(url: string): boolean {
  const host = hostOf(url)
  return host !== null && isBlockedHost(host)
}

export function isMirroredHost(host: string): boolean {
  const h = host.toLowerCase()
  return MIRRORED_DOMAINS.some((d) => h.includes(d))
}

export function isMirroredUrl(url: string): boolean {
  const host = hostOf(url)
  return host !== null && isMirroredHost(host)
}
