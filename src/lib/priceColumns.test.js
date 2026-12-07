import { describe, it, expect } from 'vitest'
import { PRICE_SELECT, priceRowToPrices } from './priceColumns'

describe('priceRowToPrices', () => {
  it('maps every stored column to its prices key', () => {
    expect(priceRowToPrices({
      price_regular_eur: 1,
      price_foil_eur: 2,
      price_regular_usd: 3,
      price_foil_usd: 4,
      price_regular_usd_ck: 5,
      price_foil_usd_ck: 6,
      price_buylist_usd_ck: 7,
      price_buylist_foil_usd_ck: 8,
      price_regular_usd_cs: 9,
      price_foil_usd_cs: 10,
      price_tix: 0.5,
    })).toEqual({
      eur: 1, eur_foil: 2, usd: 3, usd_foil: 4,
      usd_ck: 5, usd_ck_foil: 6, usd_ck_buy: 7, usd_ck_buy_foil: 8,
      usd_cs: 9, usd_cs_foil: 10, tix: 0.5,
    })
  })

  it('leaves out null and missing columns, so old cached rows read cleanly', () => {
    expect(priceRowToPrices({ price_regular_eur: 1.5, price_foil_eur: null })).toEqual({ eur: 1.5 })
    expect(priceRowToPrices(null)).toEqual({})
  })

  it('can return strings like the Scryfall payload', () => {
    expect(priceRowToPrices({ price_regular_usd_ck: 2.25 }, { asString: true })).toEqual({ usd_ck: '2.25' })
  })

  it('selects every mapped column', () => {
    expect(PRICE_SELECT.split(',')).toContain('price_regular_usd_ck')
    expect(PRICE_SELECT.split(',')).toContain('price_tix')
  })
})
