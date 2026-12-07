import { describe, it, expect } from 'vitest'
import {
  MTGJSON_PRICE_COLUMNS,
  extractMtgjsonPrices,
  latestDatedPrice,
  mergeMtgjsonPrices,
} from '../../scripts/lib/mtgjson-today-prices.mjs'
import { PRICE_COLUMN_KEYS } from './priceColumns'
import { PRICE_SOURCES } from './scryfall'
import { PRICE_FIELDS } from './filterCore'

describe('latestDatedPrice', () => {
  it('takes the newest date, rounded to cents', () => {
    expect(latestDatedPrice({ '2026-12-05': 1.2, '2026-12-06': 1.499 })).toBe(1.5)
  })

  it('ignores zero, negative and non-numeric prices', () => {
    expect(latestDatedPrice({ '2026-12-06': 0, '2026-12-05': 'x', '2026-12-04': 2 })).toBe(2)
    expect(latestDatedPrice({ '2026-12-06': -1 })).toBeNull()
  })

  it('is null for a missing map', () => {
    expect(latestDatedPrice(undefined)).toBeNull()
    expect(latestDatedPrice(null)).toBeNull()
  })
})

describe('extractMtgjsonPrices', () => {
  const entry = {
    paper: {
      cardkingdom: {
        currency: 'USD',
        retail: { normal: { '2026-12-06': 3.99 }, foil: { '2026-12-06': 7.49 }, etched: { '2026-12-06': 9 } },
        buylist: { normal: { '2026-12-06': 1.8 } },
      },
      cardsphere: { currency: 'USD', retail: { normal: { '2026-12-06': 3.1 } } },
      cardmarket: { currency: 'EUR', retail: { normal: { '2026-12-06': 2.5 } } },
    },
    mtgo: { cardhoarder: { currency: 'USD', retail: { normal: { '2026-12-06': 0.05 } } } },
  }

  it('fills only the Card Kingdom and Cardsphere columns', () => {
    expect(extractMtgjsonPrices(entry)).toEqual({
      price_regular_usd_ck: 3.99,
      price_foil_usd_ck: 7.49,
      price_buylist_usd_ck: 1.8,
      price_regular_usd_cs: 3.1,
    })
  })

  it('skips a provider that is not priced in USD', () => {
    const eur = { paper: { cardkingdom: { currency: 'EUR', retail: { normal: { '2026-12-06': 3 } } } } }
    expect(extractMtgjsonPrices(eur)).toBeNull()
  })

  it('is null when nothing usable is there', () => {
    expect(extractMtgjsonPrices({})).toBeNull()
    expect(extractMtgjsonPrices({ paper: { cardmarket: entry.paper.cardmarket } })).toBeNull()
  })
})

describe('mergeMtgjsonPrices', () => {
  it('keeps the first value per column and fills gaps from later uuids', () => {
    const merged = mergeMtgjsonPrices(
      { price_regular_usd_ck: 1 },
      { price_regular_usd_ck: 2, price_foil_usd_ck: 5 },
    )
    expect(merged).toEqual({ price_regular_usd_ck: 1, price_foil_usd_ck: 5 })
  })

  it('handles empty sides', () => {
    expect(mergeMtgjsonPrices(null, { price_tix: 1 })).toEqual({ price_tix: 1 })
    expect(mergeMtgjsonPrices({ price_tix: 1 }, null)).toEqual({ price_tix: 1 })
    expect(mergeMtgjsonPrices(null, null)).toBeNull()
  })
})

describe('price columns stay wired end to end', () => {
  it('every MTGJSON column has a prices key', () => {
    for (const column of Object.keys(MTGJSON_PRICE_COLUMNS)) {
      expect(PRICE_COLUMN_KEYS[column], column).toBeTruthy()
    }
  })

  it('every selectable price source reads keys the overlay produces', () => {
    const produced = new Set(Object.values(PRICE_COLUMN_KEYS))
    for (const source of PRICE_SOURCES) {
      expect(produced.has(source.field), `${source.id}.field`).toBe(true)
      expect(produced.has(source.foilField), `${source.id}.foilField`).toBe(true)
      // filterCore mirrors scryfall.js for the worker; a source missing there
      // silently sorts and filters by Cardmarket instead.
      expect(PRICE_FIELDS[source.id], `filterCore ${source.id}`).toEqual({
        field: source.field,
        foilField: source.foilField,
      })
    }
  })
})
