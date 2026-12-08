import { describe, it, expect } from 'vitest'
import { formatPrice, formatPriceMeta, formatMoneyNumber } from './scryfall'

describe('formatPrice', () => {
  it('groups thousands and keeps two decimals', () => {
    expect(formatPrice(14503.981, 'cardmarket_trend')).toBe('€14,503.98')
    expect(formatPrice(1234567.5, 'tcgplayer_market')).toBe('$1,234,567.50')
  })
  it('leaves small values as before', () => {
    expect(formatPrice(0.7, 'cardmarket_trend')).toBe('€0.70')
    expect(formatPrice(999.999, 'cardmarket_trend')).toBe('€1,000.00')
  })
  it('keeps the minus after the symbol and never prints -0', () => {
    expect(formatPrice(-1500.25, 'cardmarket_trend')).toBe('€-1,500.25')
    expect(formatMoneyNumber(-0)).toBe('0.00')
  })
  it('renders a dash for a missing price', () => {
    expect(formatPrice(null)).toBe('—')
    expect(formatPriceMeta(null)).toBe('—')
  })
  it('formats PriceWithMeta in its own currency', () => {
    expect(formatPriceMeta({ symbol: '$', value: 2500 })).toBe('$2,500.00')
  })
})
