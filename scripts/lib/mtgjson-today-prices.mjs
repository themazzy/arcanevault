/**
 * Card Kingdom and Cardsphere prices from MTGJSON's daily AllPricesToday.
 *
 * Scryfall's bulk export only carries Cardmarket, TCGplayer and Cardhoarder, so
 * these two stores come from MTGJSON (MIT licensed; see CLAUDE.md, Pricing).
 * MTGJSON builds once a day around 14:00 UTC, so at the 03:20 price sync these
 * numbers are ~13 h older than the Scryfall ones beside them.
 *
 * An entry looks like
 *   { paper: { cardkingdom: { currency: 'USD',
 *                             retail:  { normal: { '2026-12-06': 1.49 }, foil: {...} },
 *                             buylist: { normal: {...}, foil: {...} } },
 *              cardsphere:  { currency: 'USD', retail: { normal: {...}, foil: {...} } } } }
 * and each date map normally holds a single day. Etched finishes are left out:
 * the app models finish as a foil boolean, so an etched price would land on a
 * foil copy it does not describe.
 *
 * Pure — no IO — so it is unit-tested in src/lib/mtgjsonTodayPrices.test.js.
 */

/** card_prices column -> [provider, list, finish] in an AllPricesToday entry. */
export const MTGJSON_PRICE_COLUMNS = {
  price_regular_usd_ck:      ['cardkingdom', 'retail',  'normal'],
  price_foil_usd_ck:         ['cardkingdom', 'retail',  'foil'],
  price_buylist_usd_ck:      ['cardkingdom', 'buylist', 'normal'],
  price_buylist_foil_usd_ck: ['cardkingdom', 'buylist', 'foil'],
  price_regular_usd_cs:      ['cardsphere',  'retail',  'normal'],
  price_foil_usd_cs:         ['cardsphere',  'retail',  'foil'],
}

/** Price on the newest date in a `{ 'YYYY-MM-DD': number }` map, or null. */
export function latestDatedPrice(byDate) {
  if (!byDate || typeof byDate !== 'object') return null
  let bestDate = null
  let best = null
  for (const [date, raw] of Object.entries(byDate)) {
    const value = Number(raw)
    if (!Number.isFinite(value) || value <= 0) continue
    if (bestDate === null || date > bestDate) {
      bestDate = date
      best = value
    }
  }
  return best === null ? null : Number(best.toFixed(2))
}

/**
 * The card_prices columns this entry can fill, or null when it fills none.
 * Only USD lists are read — every column here is a USD column, and a provider
 * switching currency must not slip a different unit into it.
 */
export function extractMtgjsonPrices(entry) {
  const paper = entry?.paper
  if (!paper) return null
  let out = null
  for (const [column, [provider, list, finish]] of Object.entries(MTGJSON_PRICE_COLUMNS)) {
    const block = paper[provider]
    if (!block || (block.currency && block.currency !== 'USD')) continue
    const value = latestDatedPrice(block[list]?.[finish])
    if (value == null) continue
    if (!out) out = {}
    out[column] = value
  }
  return out
}

/**
 * Folds one more uuid's prices into what a Scryfall id already has.
 *
 * MTGJSON can give one Scryfall printing several uuids (finish variants), so a
 * printing may arrive more than once. The first value seen for a column is
 * kept; later uuids only fill columns that are still empty.
 */
export function mergeMtgjsonPrices(existing, incoming) {
  if (!incoming) return existing || null
  if (!existing) return { ...incoming }
  const merged = { ...existing }
  for (const [column, value] of Object.entries(incoming)) {
    if (merged[column] == null) merged[column] = value
  }
  return merged
}
