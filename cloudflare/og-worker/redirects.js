// Redirect-following that never leaves an allow-list.
//
// A plain fetch() follows redirects wherever they point, so a host on the
// og-image allow-list that redirects (an open redirect, a compromised page, a
// moved article) would turn the proxy into a fetcher of arbitrary URLs
// (docs/review-2026-12-12.md). Each hop is checked against the same rule as
// the first URL, and the chain is capped.

export const MAX_REDIRECT_HOPS = 3

export function isAllowedHttpsUrl(url, allowedHosts) {
  return url instanceof URL && url.protocol === 'https:' && allowedHosts.has(url.hostname)
}

/**
 * Fetches `url` with `redirect: 'manual'` and follows at most `maxHops`
 * redirects, each of which must satisfy `isAllowedHttpsUrl`. Returns the final
 * Response, or null when a hop is refused or the chain is too long.
 */
export async function fetchWithinAllowList(url, init, allowedHosts, { fetchImpl = fetch, maxHops = MAX_REDIRECT_HOPS } = {}) {
  let current = url instanceof URL ? url : new URL(url)
  if (!isAllowedHttpsUrl(current, allowedHosts)) return null
  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await fetchImpl(current.toString(), { ...init, redirect: 'manual' })
    if (res.status < 300 || res.status > 399) return res
    const location = res.headers.get('location')
    if (!location) return res
    let next
    try { next = new URL(location, current) } catch { return null }
    if (!isAllowedHttpsUrl(next, allowedHosts)) return null
    current = next
  }
  return null
}
