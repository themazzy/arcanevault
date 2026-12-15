/**
 * Deck Builder API
 *
 * - Supabase: deck-builder card search and recommendation metadata
 * - Scryfall: commander search, autocomplete, batch name fetch
 * - EDHRec: commander recommendations (json.edhrec.com — unofficial, no auth)
 * - Recommander.cards: experimental co-occurrence recommendations
 */

import { sfGet, sfUrl, getImageUri } from './scryfall'
import { getProdAppUrl } from './publicUrl'
import { sb } from './supabase'
import { legalPartnerQuery } from './commanderPartners'
import { hasSearchSyntax } from './searchSyntax'
import { fetchLookupPage } from './cardLookup'
import {
  fetchDeckBuilderDisplayPrintings,
  fetchPrintingsByName,
  mergeDisplayPrinting,
  MIN_NAME_SEARCH_LENGTH,
  rowToCard,
} from './cardSearch'
import { selectPreferredDeckPrinting } from './deckPrintingResolution'
import { TYPE_GROUPS, classifyCardType } from './cardTypeGroup'
import { createKeyedLookupCache } from './keyedLookupCache'

const SF = 'https://api.scryfall.com'
const EDHREC = 'https://json.edhrec.com'

// Deck imports go through the Cloudflare Worker proxy (the upstream APIs are
// CORS-restricted; the old relative /api/* paths only worked under the Vite
// dev proxy and 404'd in production). Exported for tests.
export function importProxyUrl(source, id) {
  return getProdAppUrl(`/api/import/${source}/${encodeURIComponent(id)}`)
}

// ── Recommander.cards (deck-aware recommendations) ─────────────────────────────
// Co-occurrence/ML recommendations that adapt to the current deck. Proxied
// through our Cloudflare worker (the upstream sends no CORS headers). Returns
// [{ oracle_id, name, score }] on success, [] on any failure / cold start — the
// caller falls back to EDHREC. Best-effort and never throws.
export async function fetchRecommenderRecs(commanderName, deckNames = [], partnerName = null, { timeoutMs = 6000 } = {}) {
  if (!commanderName) return []
  // Bound the wait: the recommender can cold-start or 502 behind a slow gateway,
  // and this call blocks the Build Assistant's initial analysis. On timeout we
  // abort and fall back to EDHREC rather than hanging the load for minutes.
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(getProdAppUrl('/api/recommend'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ card_format: 'name', commander: commanderName, partner: partnerName || null, deck: deckNames || [] }),
      signal: ctrl.signal,
    })
    if (!res.ok) return []
    const json = await res.json()
    if (json?.result_code !== 'success') return []
    return (json.data?.recommendations || []).filter(r => r?.oracle_id && r?.name)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

// ── Formats + deck metadata ─────────────────────────────────────────────────

// Live in deckMeta.js so first-load modules can use them without this module.
export { FORMATS, parseDeckMeta, serializeDeckMeta } from './deckMeta'

// ── Card type grouping ────────────────────────────────────────────────────────

// Lives in cardTypeGroup.js so the collection-side browsers can share the exact
// same ladder without importing this module. Re-exported for existing callers.
export { TYPE_GROUPS, classifyCardType }

export function groupDeckCards(deckCards) {
  const groups = new Map(TYPE_GROUPS.map(g => [g, []]))
  for (const dc of deckCards) {
    if (dc.is_commander) { groups.get('Commander').push(dc); continue }
    const g = classifyCardType(dc.type_line)
    groups.get(g).push(dc)
  }
  // Remove empty groups, but keep Commander always
  for (const [key, arr] of groups) {
    if (key !== 'Commander' && arr.length === 0) groups.delete(key)
  }
  return groups
}

// ── Card image URI helper ─────────────────────────────────────────────────────

// Delegates to scryfall's getImageUri so both helpers share one behavior
// (including deriving a missing size from the stored 'normal' URL).
export function getCardImageUri(sfCard, size = 'normal') {
  return getImageUri(sfCard, size)
}

export function getPrimaryFaceData(sfCard) {
  if (!sfCard) return null
  return sfCard.card_faces?.[0] || null
}

export function getDeckBuilderCardMeta(sfCard) {
  if (!sfCard) {
    return {
      scryfall_id: null,
      set_code: null,
      collector_number: null,
      type_line: null,
      mana_cost: null,
      cmc: null,
      color_identity: [],
      image_uri: null,
    }
  }

  const face = getPrimaryFaceData(sfCard)
  return {
    scryfall_id: sfCard.id || null,
    set_code: sfCard.set || null,
    collector_number: sfCard.collector_number || null,
    type_line: face?.type_line || sfCard.type_line || null,
    mana_cost: face?.mana_cost || sfCard.mana_cost || null,
    cmc: sfCard.cmc ?? null,
    color_identity: sfCard.color_identity || [],
    image_uri: getCardImageUri(sfCard, 'normal'),
  }
}

// ── EDHRec slug ───────────────────────────────────────────────────────────────

export function nameToSlug(name) {
  return name
    .toLowerCase()
    // EDHREC drops diacritics rather than deleting the letter (Jötun → jotun).
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    // A hyphen in the printed name stays a word break: "Nine-Fingers Keene" →
    // nine-fingers-keene. Stripping it with the other punctuation produced
    // "ninefingers-keene", which 403s.
    .replace(/-/g, ' ')
    .replace(/[^a-z0-9\s]/g, '')
    .trim()
    .replace(/\s+/g, '-')
}

// Pre-fix slugger that deleted hyphens/diacritics outright ("ninefingers-keene").
// Kept as a lower-priority candidate in case any EDHREC page still sanitizes
// that way; for names without hyphens it dedupes away.
function legacyNameToSlug(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .trim()
    .replace(/\s+/g, '-')
}

function getEdhrecCommanderSlugCandidates(name) {
  const parts = String(name || '')
    .split('//')
    .map(part => part.trim())
    .filter(Boolean)

  const candidates = [
    nameToSlug(name),
    ...parts.map(part => nameToSlug(part)),
    legacyNameToSlug(name),
    ...parts.map(part => legacyNameToSlug(part)),
  ].filter(Boolean)

  return [...new Set(candidates)]
}

// EDHREC partner / background pair pages combine both commander slugs with a
// hyphen. The site serves either order (verified), but we try alphabetical
// first (its canonical form) then the reverse to be safe. Cartesian over each
// commander's own slug candidates so diacritic/hyphen variants still resolve.
export function getEdhrecPartnerSlugCandidates(nameA, nameB) {
  const a = getEdhrecCommanderSlugCandidates(nameA)
  const b = getEdhrecCommanderSlugCandidates(nameB)
  const out = []
  for (const sa of a) {
    for (const sb of b) {
      if (!sa || !sb) continue
      out.push([sa, sb].sort().join('-'))
      out.push(`${sa}-${sb}`)
      out.push(`${sb}-${sa}`)
    }
  }
  return [...new Set(out)]
}

// ── Scryfall helpers ──────────────────────────────────────────────────────────
// sfGet (rate-limited, with Accept header) is imported from scryfall.js
const sfFetch = sfGet

/**
 * Search our Supabase oracle catalogue by card name. Format is intentionally
 * not a predicate: illegal cards remain visible with the existing warning UI.
 */
const DECK_SEARCH_PAGE_SIZE = 40

// Scryfall-syntax searches page through Scryfall's own 175-card pages; this
// holds what has been fetched per query so our 40-card pages can be cut from
// it without refetching. Small and short-lived: only the last few queries.
const _syntaxSearchCache = new Map()
const SYNTAX_CACHE_MAX = 4

async function searchCardsBySyntax(query, page, priceSource) {
  let entry = _syntaxSearchCache.get(query)
  if (!entry || page === 1) {
    entry = {
      cards: [],
      names: new Set(),
      next: `${SF}/cards/search?q=${encodeURIComponent(query)}&order=edhrec&unique=cards`,
      warnings: [],
    }
    _syntaxSearchCache.delete(query)
    _syntaxSearchCache.set(query, entry)
    while (_syntaxSearchCache.size > SYNTAX_CACHE_MAX) {
      _syntaxSearchCache.delete(_syntaxSearchCache.keys().next().value)
    }
  }
  const need = page * DECK_SEARCH_PAGE_SIZE + 1
  while (entry.cards.length < need && entry.next) {
    const res = await fetchLookupPage(entry.next)
    if (res.error) return { cards: [], hasMore: false, error: true, errorMessage: res.error }
    // One row per card name: the builder adds by name, and the display-printing
    // overlay below keys on it — `unique:prints` would otherwise collide.
    for (const card of res.data) {
      const key = (card.name || '').toLowerCase()
      if (!key || entry.names.has(key)) continue
      entry.names.add(key)
      entry.cards.push(card)
    }
    entry.next = res.nextPage
    entry.warnings = res.warnings
  }
  const start = (page - 1) * DECK_SEARCH_PAGE_SIZE
  const pageCards = entry.cards.slice(start, start + DECK_SEARCH_PAGE_SIZE)
  let displayByName = new Map()
  try {
    const displayCards = await fetchDeckBuilderDisplayPrintings(pageCards.map(card => card.name), { priceSource })
    displayByName = new Map(displayCards.map(card => [card.requested_name.toLowerCase(), card]))
  } catch { /* Price/image enrichment is best-effort; the Scryfall card still renders. */ }
  return {
    cards: pageCards.map(card => mergeDisplayPrinting(card, displayByName.get(card.name.toLowerCase()))),
    hasMore: entry.cards.length > start + DECK_SEARCH_PAGE_SIZE || !!entry.next,
    warnings: entry.warnings,
  }
}

export async function searchCards({ query = '', page = 1, priceSource = 'cardmarket_trend' } = {}) {
  const trimmedQuery = query.trim()
  if (trimmedQuery.length < 2) return { cards: [], hasMore: false }

  // Scryfall syntax ("t:goblin c:r mv<=2") goes to Scryfall, which understands
  // every keyword; plain names stay on our own oracle_cards RPC.
  if (hasSearchSyntax(trimmedQuery)) return searchCardsBySyntax(trimmedQuery, page, priceSource)
  // Plain names need a third character before the trigram index can help.
  if (trimmedQuery.length < MIN_NAME_SEARCH_LENGTH) return { cards: [], hasMore: false }

  const safePage = Math.max(1, Number.parseInt(page, 10) || 1)
  const { data, error } = await sb.rpc('search_deck_builder_cards', {
    search_term: trimmedQuery,
    page_size: DECK_SEARCH_PAGE_SIZE + 1,
    page_offset: (safePage - 1) * DECK_SEARCH_PAGE_SIZE,
  })

  if (error) return { cards: [], hasMore: false, error: true }

  const matches = (data || []).map(rowToCard).filter(Boolean)
  const pageCards = matches.slice(0, DECK_SEARCH_PAGE_SIZE)
  let displayByName = new Map()
  try {
    const displayCards = await fetchDeckBuilderDisplayPrintings(
      pageCards.map(card => card.name),
      { priceSource },
    )
    displayByName = new Map(displayCards.map(card => [card.requested_name.toLowerCase(), card]))
  } catch { /* Price/image enrichment is best-effort; core search still works. */ }
  return {
    cards: pageCards.map(card => mergeDisplayPrinting(card, displayByName.get(card.name.toLowerCase()))),
    hasMore: matches.length > DECK_SEARCH_PAGE_SIZE,
  }
}

// Scryfall's `is:commander` answers "can be in a command zone", which is not the
// same as "can be your commander on its own". The 60 non-creature cards it
// returns are 26 Vehicles and 5 Spacecraft — both legal solo — plus 29
// Backgrounds, which are only ever the SECOND card beside a "Choose a
// Background" commander. Offering one as a primary commander builds an illegal
// deck, and the picker gives it no partner search either (a Background has no
// partner ability of its own), so there is no way to make it legal afterwards.
//
// Backgrounds are still reachable where they belong: the partner picker lists
// them via legalPartnerQuery's `type:background` branch.
export const PRIMARY_COMMANDER_ONLY = 'is:commander -type:background'

/** Search for valid commanders */
export async function searchCommanders(q, scope = 'commander') {
  if (!q || q.length < 2) return []
  const filter = scope === 'companion' ? 'keyword:companion' : PRIMARY_COMMANDER_ONLY
  const query = encodeURIComponent(`"${q}" ${filter}`)
  const data = await sfFetch(`${SF}/cards/search?q=${query}&order=edhrec&unique=cards`)
  return (data?.data || []).slice(0, 12)
}

/**
 * List the legal partners for a commander with a partner-style ability.
 * `descriptor` comes from detectPartnerType; `typed` is the second search-bar
 * filter. For "Partner with [name]" the specifically-named partner is pinned to
 * the top (and fetched if EDHREC ordering pushed it off the returned page).
 */
export async function searchLegalPartners(descriptor, commanderName, typed = '') {
  const q = legalPartnerQuery(descriptor, commanderName, typed)
  if (!q) return []
  const data = await sfFetch(`${SF}/cards/search?q=${encodeURIComponent(q)}&order=edhrec&unique=cards`)
  let cards = data?.data || []
  if (descriptor?.type === 'partner-with' && descriptor.name) {
    const target = descriptor.name.toLowerCase()
    if (!cards.some(c => (c.name || '').toLowerCase() === target)) {
      const [named] = await fetchCardsByNames([descriptor.name]).catch(() => [])
      if (named) cards = [named, ...cards]
    } else {
      cards = [...cards].sort((a, b) =>
        (b.name?.toLowerCase() === target ? 1 : 0) - (a.name?.toLowerCase() === target ? 1 : 0))
    }
  }
  return cards.slice(0, 40)
}

/**
 * Roll a uniformly random legal commander.
 *
 * `game:paper` keeps digital-only cards out (they have no printing to own and
 * no EDHREC presence for Build Assist to work from); `legal:commander` keeps
 * banned and un-cards out. `excludeName` stops a re-roll from handing back the
 * commander already on screen.
 *
 * `noCache` matters: /cards/random is a plain GET, so a cached response would
 * return the same commander for every roll in a session.
 *
 * @returns {Promise<object|null>} a full Scryfall card, or null if the roll failed
 */
export async function fetchRandomCommander({ excludeName = '' } = {}) {
  // PRIMARY_COMMANDER_ONLY, not a bare is:commander: 30 of the 3,411 cards in
  // this pool are Backgrounds, so roughly 1 roll in 114 handed the user a card
  // that cannot legally be a commander by itself.
  const parts = [PRIMARY_COMMANDER_ONLY, 'legal:commander', 'game:paper']
  if (excludeName) parts.push(`-!"${String(excludeName).replace(/"/g, '')}"`)
  const card = await sfFetch(`${SF}/cards/random?q=${encodeURIComponent(parts.join(' '))}`, { noCache: true })
  return card?.object === 'card' ? card : null
}

/**
 * Roll a random legal partner / background for a commander that has a
 * partner-style ability. Reuses the exact query the partner picker lists from,
 * so a rolled partner is always one the user could have chosen by hand.
 */
export async function fetchRandomPartner(descriptor, commanderName) {
  const query = legalPartnerQuery(descriptor, commanderName)
  if (!query) return null
  const card = await sfFetch(`${SF}/cards/random?q=${encodeURIComponent(query)}`, { noCache: true })
  return card?.object === 'card' ? card : null
}

/** Batch-fetch Scryfall card data by name list (for enriching EDHRec results) */
export async function fetchCardsByNames(names) {
  if (!names?.length) return []
  const results = []
  for (let i = 0; i < names.length; i += 75) {
    const batch = names.slice(i, i + 75).map(name => ({ name }))
    try {
      const res = await fetch(sfUrl(`${SF}/cards/collection`), {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body:    JSON.stringify({ identifiers: batch }),
      })
      if (res.ok) {
        const data = await res.json()
        results.push(...(data.data || []))
      }
    } catch {}
    if (i + 75 < names.length) await new Promise(r => setTimeout(r, 150))
  }
  return results
}

// Convert the bounded recommendation RPC response into the Scryfall-like shape
// already consumed throughout DeckBuilder. Image variants intentionally point
// at the stored normal image; recommendation tiles do not need a second CDN URL.
export function recommendationMetadataRowToCard(row) {
  if (!row?.name || !row?.scryfall_id) return null
  const imageUris = row.image_uri || row.art_crop_uri
    ? {
        small: row.image_uri || row.art_crop_uri,
        normal: row.image_uri || row.art_crop_uri,
        large: row.image_uri || row.art_crop_uri,
        art_crop: row.art_crop_uri || row.image_uri,
      }
    : null
  return {
    requested_name: row.requested_name || row.name,
    id: row.scryfall_id,
    lang: row.lang || null,
    oracle_id: row.oracle_id || null,
    name: row.name,
    set: row.set_code || null,
    set_code: row.set_code || null,
    collector_number: row.collector_number || null,
    set_name: row.set_name || null,
    type_line: row.type_line || '',
    oracle_text: row.oracle_text || '',
    mana_cost: row.mana_cost || '',
    cmc: row.cmc ?? 0,
    color_identity: row.color_identity || [],
    colors: row.colors || [],
    legalities: row.legalities || {},
    image_uris: imageUris,
    rarity: row.rarity || null,
    artist: row.artist || null,
    power: row.power ?? null,
    toughness: row.toughness ?? null,
    produced_mana: row.produced_mana || [],
    keywords: row.keywords || [],
    card_faces: row.card_faces || null,
  }
}

/**
 * Resolve recommendation names from the shared Supabase card dictionary.
 * Rankings still come from EDHREC/Recommander; this replaces runtime Scryfall
 * enrichment for images, rules text, print identity, and format legalities.
 */
// The RPC's cost is strongly superlinear in batch size (measured: 100 names
// ≈ 325 ms, 250 names ≈ 3.2 s), so a single big batch sits close enough to the
// 8 s statement timeout that it fails intermittently under autovacuum load.
// A build plan asks for ~250 names at once, and it was timing out often enough
// that unowned EDHREC suggestions regularly arrived with no oracle text and no
// cmc — which silently demotes them to header/type classification (every mana
// dork becomes "Creatures" → Synergy instead of Ramp) and zeroes curve fit.
// Smaller batches are also *faster* in total, so there is no trade here.
export const RECOMMENDATION_META_BATCH = 75

// How many of those batches are in flight at once. A ~250-name build plan is
// four batches, and running them one after another meant the panel waited for
// the sum of four independent queries — on the RPC that is already the slowest
// thing on the path. They don't read each other's results, so the only reason
// to serialize was that nobody had unserialized it.
//
// Three, not unbounded: the reason batches are 75 in the first place is that
// this RPC's cost is superlinear and lives near the statement timeout, so
// firing all four at a loaded database trades one kind of failure for another.
// Three keeps the connection count low enough that each still runs at roughly
// its solo cost, and the split-and-retry below stays the safety net.
export const RECOMMENDATION_META_CONCURRENCY = 3

export async function fetchRecommendationMetadataByNames(names) {
  const uniqueNames = [...new Set((names || []).map(name => String(name || '').trim()).filter(Boolean))]
  if (!uniqueNames.length) return []
  const cards = []
  let failed = 0
  let lastError = null

  const run = async batch => {
    const { data, error } = await sb.rpc('get_recommendation_card_metadata', { requested_names: batch })
    if (error) throw error
    cards.push(...(data || []).map(recommendationMetadataRowToCard).filter(Boolean))
  }

  const runWithRetry = async batch => {
    try {
      await run(batch)
    } catch (err) {
      lastError = err
      // One retry — a statement timeout is load-dependent, not a bad request.
      // Split it when there is something to split, so the retry is also cheaper.
      const halves = batch.length > 1
        ? [batch.slice(0, Math.ceil(batch.length / 2)), batch.slice(Math.ceil(batch.length / 2))]
        : [batch]
      // Each half is attempted independently — one bad half must not cancel the
      // other. Partial metadata beats none: callers classify per card, so losing
      // a slice costs a few classifications instead of the whole build plan.
      // Sequential on purpose: this path only runs because the database just
      // refused the work, so the retry does not also double the pressure.
      for (const half of halves) {
        try {
          await run(half)
        } catch (err2) {
          lastError = err2
          failed += 1
        }
      }
    }
  }

  const batches = []
  for (let i = 0; i < uniqueNames.length; i += RECOMMENDATION_META_BATCH) {
    batches.push(uniqueNames.slice(i, i + RECOMMENDATION_META_BATCH))
  }
  // runWithRetry never rejects (it records into `failed`/`lastError`), so a
  // window can't lose its siblings to one rejection.
  for (let i = 0; i < batches.length; i += RECOMMENDATION_META_CONCURRENCY) {
    await Promise.all(batches.slice(i, i + RECOMMENDATION_META_CONCURRENCY).map(runWithRetry))
  }

  // Only surface the error when nothing at all resolved — otherwise callers
  // would throw away good rows they can use.
  if (!cards.length && failed) throw lastError
  return cards
}

// Same data as fetchRecommendationMetadataByNames, through a session cache keyed
// by the exact requested name (the RPC matches case-sensitively). A deck edit
// then asks the database only for names it has not seen, and concurrent callers
// share one request per name. Oracle data changes weekly at most, so 6 hours.
const recommendationMetadataCache = createKeyedLookupCache({
  fetchMany: names => fetchRecommendationMetadataByNames(names),
  keyOfRow: card => card?.requested_name || card?.name || null,
})

export function fetchRecommendationMetadataCached(names) {
  return recommendationMetadataCache.lookup(
    (names || []).map(name => String(name || '').trim()).filter(Boolean),
  )
}

export async function fetchCardsByScryfallIds(ids) {
  if (!ids?.length) return []
  const results = []
  for (let i = 0; i < ids.length; i += 75) {
    const batch = ids.slice(i, i + 75).map(id => ({ id }))
    try {
      const res = await fetch(sfUrl(`${SF}/cards/collection`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ identifiers: batch }),
      })
      if (res.ok) {
        const data = await res.json()
        results.push(...(data.data || []))
      }
    } catch {}
    if (i + 75 < ids.length) await new Promise(r => setTimeout(r, 150))
  }
  return results
}

export async function fetchPaperPrintings(name) {
  return fetchPrintingsByName(name, { language: 'all' })
}

// Compatibility exports used by version pickers and import flows.
export function pickAutomaticDeckPrinting(printings, fallbackCard = null) {
  return selectPreferredDeckPrinting({ printings, fallbackCard })?.sfCard || null
}

// ── EDHRec ────────────────────────────────────────────────────────────────────

// LRU-bounded cache for EDHRec recommendation payloads. A long-running session
// would otherwise accumulate one entry per (formatId, commander slug) forever.
const EDH_CACHE_MAX = 50
const _edhCache = new Map()
function edhCacheGet(key) {
  if (!_edhCache.has(key)) return undefined
  const value = _edhCache.get(key)
  _edhCache.delete(key)
  _edhCache.set(key, value)
  return value
}
function edhCacheSet(key, value) {
  if (_edhCache.has(key)) _edhCache.delete(key)
  _edhCache.set(key, value)
  while (_edhCache.size > EDH_CACHE_MAX) {
    const first = _edhCache.keys().next().value
    _edhCache.delete(first)
  }
}

/**
 * Fetch commander recommendations from EDHRec.
 * Returns { categories: [{ header, tag, cards: [{name, inclusion, synergy, cmc, type}] }] }
 * Returns null on failure.
 */
// EDHRec: the /pages/ path allows direct browser requests (no CORS block).
// The old /commanders/ path was blocked by Cloudflare; /pages/commanders/ is not.
//
// A slug EDHREC knows but does not consider canonical answers **200 with a body
// of `{"redirect": "/commanders/<canonical>"}`** rather than a 404 or an HTTP
// redirect. Only the response status was checked, so that stub counted as a
// successful page: the caller stopped trying other slugs and got a result with
// zero card lists. Follow the pointer instead — it names the page we wanted.
//
// Depth-capped at one hop. EDHREC should never chain these, and a loop here
// would hang the build assistant rather than degrade it.
async function edhrecFetch(path, { depth = 0 } = {}) {
  try {
    const res = await fetch(`${EDHREC}/pages/${path}`)
    if (!res.ok) return null
    const data = await res.json()
    if (data?.redirect && typeof data.redirect === 'string') {
      if (depth >= 1) return null
      const target = data.redirect.replace(/^\/+/, '').replace(/\.json$/, '')
      if (!target) return null
      return await edhrecFetch(`${target}.json`, { depth: depth + 1 })
    }
    return data
  } catch {
    return null
  }
}

// A page is only usable if it actually carries recommendations. Anything else
// (a redirect stub we could not follow, a stripped payload) must fall through
// to the next slug candidate — accepting it strands the build assistant with no
// suggestions at all, which looks like "auto-fill stopped working" rather than
// like a failed fetch.
function hasCardlists(data) {
  return (data?.container?.json_dict?.cardlists || []).some(cl => cl?.cardviews?.length)
}

export async function fetchEdhrecCommander(commanderName, formatId = 'commander', { themeSlug = '', partnerName = '' } = {}) {
  // With a partner/background, EDHREC's pair page (both slugs) is far more
  // representative than either solo page; solo candidates stay as the fallback.
  const partnerSlugs = partnerName ? getEdhrecPartnerSlugCandidates(commanderName, partnerName) : []
  const slugs = [...partnerSlugs, ...getEdhrecCommanderSlugCandidates(commanderName)]
  // EDHRec has dedicated Brawl pages at /pages/commanders/<slug>/brawl.json and
  // per-archetype theme pages at /pages/commanders/<slug>/<theme>.json. A theme
  // takes precedence over the brawl subpath; both fall back to the base page.
  const subPath = themeSlug ? `/${themeSlug}` : (formatId === 'brawl' ? '/brawl' : '')
  const cacheKey = themeSlug
    ? `theme:${themeSlug}${partnerName ? ':' + nameToSlug(partnerName) : ''}`
    : (formatId === 'brawl' ? 'brawl' : 'commander') + (partnerName ? ':' + nameToSlug(partnerName) : '')
  for (const slug of slugs) {
    const hit = edhCacheGet(`${cacheKey}:${slug}`)
    if (hit) return hit
  }

  try {
    let data = null
    let resolvedSlug = null

    for (const slug of slugs) {
      const page = await edhrecFetch(`commanders/${slug}${subPath}.json`)
      if (hasCardlists(page)) {
        data = page
        resolvedSlug = slug
        break
      }
    }

    // Theme/brawl-specific page may not exist — fall back to the base commander page.
    if (!data && subPath) {
      for (const slug of slugs) {
        const page = await edhrecFetch(`commanders/${slug}.json`)
        if (hasCardlists(page)) {
          data = page
          resolvedSlug = slug
          break
        }
      }
    }

    if (!data) throw new Error('all commander slugs failed')

    const cardlists = data?.container?.json_dict?.cardlists || []
    const result = {
      commander: data?.commanders?.[0] || null,
      // Deck archetypes for this commander (Infect, +1/+1 Counters, …), ranked
      // by deck count. Used by the build assistant's theme selector.
      themes: (data?.panels?.taglinks || [])
        .filter(t => t?.slug && t?.value)
        .map(t => ({ slug: t.slug, label: t.value, count: t.count ?? 0 })),
      categories: cardlists
        .filter(cl => cl.cardviews?.length)
        .map(cl => ({
          header: cl.header,
          tag:    cl.tag,
          // EDHREC renamed the per-card deck count `inclusion` → `num_decks`
          // (kept `inclusion` as a fallback for older fixtures/caches), and this
          // payload no longer carries per-card `cmc`/`type`/`color_identity` at
          // all — those are resolved downstream from our own card metadata RPC.
          // Missing `num_decks` here silently zeroed every recommendation's
          // inclusion %, collapsing the "best cards" ranking to curve/alpha order.
          cards:  cl.cardviews.map(cv => ({
            name:           cv.name,
            slug:           cv.sanitized,
            inclusion:      cv.num_decks       ?? cv.inclusion ?? 0,
            potentialDecks: cv.potential_decks ?? 0,
            synergy:        cv.synergy         ?? 0,
            cmc:            cv.cmc             ?? 0,
            type:           cv.type            ?? '',
            colorIdentity:  cv.color_identity  || [],
          })),
        })),
    }

    // Only cache under the slug we actually resolved — the others returned 404
    // for this format, so caching them would mask future format-specific hits.
    if (resolvedSlug) edhCacheSet(`${cacheKey}:${resolvedSlug}`, result)
    return result
  } catch (err) {
    console.warn('[EDHRec] failed for', commanderName, err.message)
    return null
  }
}


// ── Deck import ───────────────────────────────────────────────────────────────

/**
 * Detect which service a URL belongs to and extract the deck ID.
 * Returns { source: 'archidekt'|'moxfield'|'goldfish', id: string } or null.
 */
export function parseImportUrl(url) {
  const archidekt = url.match(/archidekt\.com\/decks\/(\d+)/)
  if (archidekt) return { source: 'archidekt', id: archidekt[1] }

  // Moxfield deck IDs are short opaque slugs (e.g. "abc123_xy-Z"). Restrict
  // length so non-deck routes like /decks/help can't masquerade as IDs.
  const moxfield = url.match(/moxfield\.com\/decks\/([A-Za-z0-9_-]{6,40})(?:[/?#]|$)/)
  if (moxfield) return { source: 'moxfield', id: moxfield[1] }

  const goldfish = url.match(/mtggoldfish\.com\/deck\/(\d+)/)
  if (goldfish) return { source: 'goldfish', id: goldfish[1] }

  return null
}

/**
 * Parse a plain-text decklist (standard MTG format).
 * Supports:
 *   "4 Lightning Bolt"
 *   "4x Lightning Bolt"
 *   "Lightning Bolt"                        (qty defaults to 1)
 *   "4 Lightning Bolt (M10) 155"            (set code + collector number preserved)
 *   "4 Lightning Bolt [M10]"                (bracket set code)
 *   "4 *F* Lightning Bolt"                  (MTGO foil marker)
 *   "4 Lightning Bolt (M10) 155 [Foil]"     (Moxfield-style foil)
 *   Section headers: "Commander:", "Deck:", "Attractions:", "Sideboard:", "// Comment"
 * Returns [{ name, qty, isCommander, board, setCode, collectorNumber, foil }]
 */
export function parseTextDecklist(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  const cards = []
  let board = 'main'
  let inCommander = false

  for (const line of lines) {
    // Section headers
    if (/^(\/\/\s*)?(commander|commanders)/i.test(line)) { inCommander = true; board = 'main'; continue }
    if (/^(\/\/\s*)?(deck|mainboard|main board)/i.test(line)) { inCommander = false; board = 'main'; continue }
    if (/^(\/\/\s*)?(attractions?|attraction deck)/i.test(line)) { inCommander = false; board = 'attraction'; continue }
    if (/^(\/\/\s*)?(sideboard|side board)/i.test(line)) { inCommander = false; board = 'side'; continue }
    if (/^(\/\/\s*)?(maybeboard|maybe)/i.test(line)) { inCommander = false; board = 'maybe'; continue }
    if (line.startsWith('//')) continue // other comments

    let rest = line

    // Detect and strip foil markers. Anchored to word boundaries / end-of-line
    // so a hypothetical card name containing the literal substring won't be stripped.
    let foil = false
    if (/(?:^|\s)\*F\*(?:\s|$)/i.test(rest) || /\[foil\]\s*$/i.test(rest) || /\(foil\)\s*$/i.test(rest)) {
      foil = true
      rest = rest
        .replace(/(?:^|\s)\*F\*(?=\s|$)/gi, ' ')
        .replace(/\s*\[foil\]\s*$/gi, '')
        .replace(/\s*\(foil\)\s*$/gi, '')
        .trim()
    }

    // Extract optional qty at start: "4 " or "4x "
    let qty = 1
    const qtyMatch = rest.match(/^(\d+)x?\s+/)
    if (qtyMatch) {
      qty = parseInt(qtyMatch[1], 10)
      rest = rest.slice(qtyMatch[0].length)
    }

    // Extract set code + optional collector number from the end of the line:
    //   "(M10) 155" or "[M10] 155" or "(M10)" or "[M10]"
    //   "(plst) IKO-250" means the concrete printed card is IKO #250.
    // Set codes are 2-6 alphanumeric chars; collector numbers may have a trailing letter (e.g. 155a)
    let setCode = null
    let collectorNumber = null
    const sourcePrintMatch = rest.match(/\s+[([]([A-Za-z0-9]{2,6})[)\]]\s+([A-Za-z0-9]{2,6})-(\d+[a-z]?)\s*$/)
    if (sourcePrintMatch) {
      setCode = sourcePrintMatch[2].toLowerCase()
      collectorNumber = sourcePrintMatch[3] || null
      rest = rest.slice(0, sourcePrintMatch.index).trim()
    }
    const setMatch = !sourcePrintMatch && rest.match(/\s+[([]([A-Za-z0-9]{2,6})[)\]]\s*(\d+[a-z]?)?\s*$/)
    if (setMatch) {
      setCode = setMatch[1].toLowerCase()
      collectorNumber = setMatch[2] || null
      rest = rest.slice(0, setMatch.index).trim()
    }

    // Strip back-face suffix: "Front // Back" → "Front"
    rest = rest.replace(/\s*\/\/.*$/, '').trim()

    const name = rest
    if (!name || qty < 1) continue
    cards.push({ name, qty, isCommander: inCommander, board, setCode, collectorNumber, foil })
    inCommander = false // only first card after Commander: header is commander
  }

  return cards
}

/**
 * Import a deck from Archidekt.
 * Returns { name, format, cards: [{ name, qty, isCommander, board, scryfallId, setCode, collectorNumber }] }
 */
export async function importFromArchidekt(deckId) {
  const res = await fetch(importProxyUrl('archidekt', deckId))
  if (!res.ok) throw new Error(`Archidekt ${res.status}`)
  const data = await res.json()

  // Find the premier category (Commander slot)
  const premierCats = new Set(
    (data.categories || []).filter(c => c.isPremier).map(c => String(c.name || '').toLowerCase())
  )

  const FORMAT_MAP = { 3: 'commander', 1: 'standard', 2: 'modern', 11: 'pioneer', 4: 'legacy', 5: 'vintage', 10: 'pauper', 14: 'brawl' }
  const getArchidektBoard = (categories = []) => {
    const names = categories.map(cat => String(cat?.name || cat || '').trim().toLowerCase())
    if (names.some(name => name === 'attraction' || name === 'attractions' || name.includes('attraction deck'))) return 'attraction'
    if (names.some(name => name.includes('maybeboard') || name === 'maybe' || name.includes('maybe board'))) return 'maybe'
    if (names.some(name => name.includes('sideboard') || name.includes('side board'))) return 'side'
    return 'main'
  }

  const cards = (data.cards || [])
    .filter(c => !c.deletedAt)
    .map(c => {
      const isCommander = (c.categories || []).some(cat => premierCats.has(String(cat?.name || cat || '').toLowerCase()))
      const board = isCommander ? 'main' : getArchidektBoard(c.categories || [])
      return {
        name:             c.card?.oracleCard?.name || '',
        qty:              c.quantity || 1,
        isCommander,
        board,
        scryfallId:       c.card?.uid || null,
        setCode:          c.card?.edition?.editioncode || null,
        collectorNumber:  c.card?.collectorNumber || null,
        foil:             c.modifier === 'Foil',
      }
    })
    .filter(c => c.name)

  return {
    name:   data.name || 'Imported Deck',
    format: FORMAT_MAP[data.deckFormat] || 'commander',
    cards,
  }
}

/**
 * Import a deck from Moxfield (requires no auth for some public decks via proxy).
 * Falls back gracefully — callers should catch and prompt user to paste text instead.
 */
export async function importFromMoxfield(deckId) {
  const res = await fetch(importProxyUrl('moxfield', deckId))
  if (!res.ok) throw new Error(`Moxfield ${res.status} — paste the deck text instead`)
  const data = await res.json()

  const cards = []

  const addBoard = (board, boardName, isCommander = false) => {
    for (const [, entry] of Object.entries(board || {})) {
      cards.push({
        name:            entry.card?.name || '',
        qty:             entry.quantity || 1,
        isCommander,
        board:           boardName,
        scryfallId:      entry.card?.scryfall_id || null,
        setCode:         entry.card?.set || null,
        collectorNumber: entry.card?.cn || null,
        foil:            entry.isFoil || false,
      })
    }
  }

  addBoard(data.commanders, 'main', true)
  addBoard(data.mainboard,  'main', false)
  addBoard(data.attractions, 'attraction', false)
  addBoard(data.sideboard,  'side', false)
  addBoard(data.maybeboard, 'maybe', false)

  return {
    name:   data.name || 'Imported Deck',
    format: data.format || 'commander',
    cards:  cards.filter(c => c.name),
  }
}

/**
 * Import a deck from MTGGoldfish (plain text download).
 */
export async function importFromGoldfish(deckId) {
  const res = await fetch(importProxyUrl('goldfish', deckId))
  // MTGGoldfish sits behind a Cloudflare JS challenge that blocks server-side
  // fetches — expect 403s here. Steer the user to the paste flow.
  if (!res.ok) throw new Error('MTGGoldfish blocks automated imports — open the deck, use Export → copy the decklist, and paste it here instead.')
  const text = await res.text()
  const cards = parseTextDecklist(text)
  return { name: 'Goldfish Import', format: 'commander', cards }
}

/**
 * Main import entry point. Detects source from URL and fetches deck data.
 * Returns { name, format, cards } or throws with a user-friendly message.
 */
export async function importDeckFromUrl(url) {
  const parsed = parseImportUrl(url.trim())
  if (!parsed) throw new Error('Unrecognised URL. Paste a deck link from Archidekt, Moxfield, or MTGGoldfish.')

  if (parsed.source === 'archidekt') return importFromArchidekt(parsed.id)
  if (parsed.source === 'moxfield')  return importFromMoxfield(parsed.id)
  if (parsed.source === 'goldfish')  return importFromGoldfish(parsed.id)

  throw new Error('Unsupported source')
}

// ── Debounce helper ───────────────────────────────────────────────────────────

export function makeDebouncer(ms = 300) {
  let timer
  return (fn) => {
    clearTimeout(timer)
    timer = setTimeout(fn, ms)
  }
}
