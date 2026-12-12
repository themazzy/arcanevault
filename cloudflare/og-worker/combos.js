// Commander Spellbook combo lookup (deckloom.app/api/combos).
//
// Moved here from the `combo-proxy` Supabase Edge Function (2026-12-12,
// docs/review-2026-12-12.md S1). That function ran with verify_jwt = false
// and no rate limit, so anyone could spend the project's shared Edge Function
// invocation allowance, which push notifications and the admin tools live on
// too. The worker has its own free quota, sits behind Cloudflare's rate
// limiting, and caches identical decks.
//
// Spellbook's API is CORS-restricted and wants its own Origin/Referer, so the
// browser can't call it directly. The body is rebuilt to the exact shape
// Spellbook expects. This must never become an open proxy.

export const COMBOS_UPSTREAM = 'https://backend.commanderspellbook.com/find-my-combos/'
export const COMBOS_MAX_BODY_BYTES = 50_000
// A Commander deck is 100 cards; the cap leaves room for 60-card formats with
// sideboards and the odd oversized list, without letting one call be huge.
export const COMBOS_MAX_CARDS = 250
export const COMBOS_MAX_NAME_LENGTH = 200
// Spellbook's combo data changes slowly; an hour absorbs re-opens and the
// build assistant's repeated checks of the same list.
export const COMBOS_CACHE_TTL_S = 60 * 60

function toCardList(value, limit) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const name = entry && typeof entry === 'object' ? entry.card : undefined
    if (typeof name !== 'string') continue
    const trimmed = name.trim().slice(0, COMBOS_MAX_NAME_LENGTH)
    if (!trimmed) continue
    out.push({ card: trimmed })
    if (out.length >= limit) break
  }
  return out
}

/**
 * Rebuilds `{ commanders, main }` from an untrusted body. Returns null when
 * there is nothing to look up.
 */
export function sanitizeComboBody(body) {
  const src = body && typeof body === 'object' ? body : {}
  const commanders = toCardList(src.commanders, 4)
  const main = toCardList(src.main, COMBOS_MAX_CARDS)
  if (!commanders.length && !main.length) return null
  return { commanders, main }
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

// Cache keys must be absolute GET URLs; this host is never fetched.
export function buildComboCacheKey(hash) {
  return `https://combo-cache.deckloom.app/${hash}`
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
}
const JSON_HEADERS = { ...CORS, 'Content-Type': 'application/json; charset=utf-8' }

function json(data, status) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS })
}

export async function handleCombos(request, ctx) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)

  const raw = await request.text()
  if (raw.length > COMBOS_MAX_BODY_BYTES) return json({ error: 'Request body too large.' }, 413)

  let parsed = null
  try { parsed = JSON.parse(raw) } catch { return json({ error: 'Invalid JSON body.' }, 400) }
  const upstreamBody = sanitizeComboBody(parsed)
  if (!upstreamBody) return json({ error: 'A non-empty commanders or main list is required.' }, 400)

  const payload = JSON.stringify(upstreamBody)
  const cache = caches.default
  const cacheKey = new Request(buildComboCacheKey(await sha256Hex(payload)), { method: 'GET' })
  const hit = await cache.match(cacheKey)
  if (hit) return new Response(hit.body, { status: 200, headers: JSON_HEADERS })

  let upstream
  try {
    upstream = await fetch(COMBOS_UPSTREAM, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: 'https://commanderspellbook.com',
        Referer: 'https://commanderspellbook.com/',
        'User-Agent': 'DeckLoom combo lookup (+https://deckloom.app)',
      },
      body: payload,
    })
  } catch {
    return json({ error: 'Combo lookup failed.' }, 502)
  }

  const text = await upstream.text()
  if (!upstream.ok) return new Response(text, { status: upstream.status, headers: JSON_HEADERS })

  // Only successful answers are cached, so an upstream outage is retried.
  ctx?.waitUntil?.(cache.put(cacheKey, new Response(text, {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `max-age=${COMBOS_CACHE_TTL_S}` },
  })))
  return new Response(text, { status: 200, headers: JSON_HEADERS })
}
