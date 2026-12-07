// The one mapping from a `card_prices` row to the Scryfall-shaped `prices`
// object every price helper reads (getPrice, getPriceWithMeta, filterCore).
//
// Cardmarket and TCGplayer use Scryfall's own keys. Card Kingdom, Cardsphere
// and the Card Kingdom buylist come from MTGJSON (see
// scripts/lib/mtgjson-today-prices.mjs) and have no Scryfall key, so they get
// ours: `usd_ck`, `usd_cs`, `usd_ck_buy` (+ `_foil`). `tix` is Scryfall's.
//
// Readers add a column here and nowhere else; PRICE_SOURCES in scryfall.js and
// PRICE_FIELDS in filterCore.js name the keys on the right.
export const PRICE_COLUMN_KEYS = {
  price_regular_eur:         'eur',
  price_foil_eur:            'eur_foil',
  price_regular_usd:         'usd',
  price_foil_usd:            'usd_foil',
  price_regular_usd_ck:      'usd_ck',
  price_foil_usd_ck:         'usd_ck_foil',
  price_buylist_usd_ck:      'usd_ck_buy',
  price_buylist_foil_usd_ck: 'usd_ck_buy_foil',
  price_regular_usd_cs:      'usd_cs',
  price_foil_usd_cs:         'usd_cs_foil',
  price_tix:                 'tix',
}

/** Comma-separated price columns, for a PostgREST `select`. */
export const PRICE_SELECT = Object.keys(PRICE_COLUMN_KEYS).join(',')

/**
 * `prices` object for one row. Absent and null columns are left out, so a row
 * cached before a column existed reads the same as one with no price there.
 * `asString` matches Scryfall's own payload, where prices are strings.
 */
export function priceRowToPrices(row, { asString = false } = {}) {
  const prices = {}
  if (!row) return prices
  for (const [column, key] of Object.entries(PRICE_COLUMN_KEYS)) {
    const value = row[column]
    if (value == null) continue
    prices[key] = asString ? String(value) : value
  }
  return prices
}
