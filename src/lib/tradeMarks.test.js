import { describe, it, expect } from 'vitest'
import {
  stopOfferingRows,
  buildTradeMarkRows, canMarkFolderForTrade, isFolderForTrade, placementTradeQty, tileTradeQty,
  tradeOverrideFor,
} from './tradeMarks'

describe('placementTradeQty', () => {
  it('offers the marked copies, never more than the placement holds', () => {
    expect(placementTradeQty({ qty: 4, tradeQty: 2 })).toBe(2)
    expect(placementTradeQty({ qty: 1, tradeQty: 3 })).toBe(1)
    expect(placementTradeQty({ qty: 3 })).toBe(0)
  })

  it('offers every copy in a marked folder or with the whole collection marked', () => {
    expect(placementTradeQty({ qty: 4, tradeQty: null, folderForTrade: true })).toBe(4)
    expect(placementTradeQty({ qty: 4, tradeAll: true })).toBe(4)
  })

  it('lets a copy override exclude a card from a marked folder, or offer only some', () => {
    expect(placementTradeQty({ qty: 4, tradeQty: 0, folderForTrade: true })).toBe(0)
    expect(placementTradeQty({ qty: 4, tradeQty: 1, tradeAll: true })).toBe(1)
  })
})

describe('tradeOverrideFor', () => {
  it('outside a marked scope, a mark is a count and unmarking clears it', () => {
    expect(tradeOverrideFor({ forTrade: true, selectedQty: 2, placementQty: 4, scopeActive: false })).toBe(2)
    expect(tradeOverrideFor({ forTrade: true, selectedQty: 4, placementQty: 4, scopeActive: false })).toBe(4)
    expect(tradeOverrideFor({ forTrade: false, selectedQty: 4, placementQty: 4, scopeActive: false })).toBe(null)
  })

  it('inside a marked scope, unmarking excludes and offering every copy follows the scope', () => {
    expect(tradeOverrideFor({ forTrade: false, selectedQty: 1, placementQty: 4, scopeActive: true })).toBe(0)
    expect(tradeOverrideFor({ forTrade: true, selectedQty: 4, placementQty: 4, scopeActive: true })).toBe(null)
    expect(tradeOverrideFor({ forTrade: true, selectedQty: 1, placementQty: 4, scopeActive: true })).toBe(1)
  })
})

describe('folder marks', () => {
  it('applies to binders and collection decks only', () => {
    expect(canMarkFolderForTrade({ type: 'binder' })).toBe(true)
    expect(canMarkFolderForTrade({ type: 'deck' })).toBe(true)
    expect(canMarkFolderForTrade({ type: 'list' })).toBe(false)
    expect(canMarkFolderForTrade({ type: 'builder_deck' })).toBe(false)
    expect(canMarkFolderForTrade({ type: 'binder', description: '{"isGroup":true}' })).toBe(false)
  })

  it('reads for_trade, not the retired isTradeBinder flag', () => {
    expect(isFolderForTrade({ type: 'binder', for_trade: true })).toBe(true)
    expect(isFolderForTrade({ type: 'binder', description: '{"isTradeBinder":true}' })).toBe(false)
    expect(isFolderForTrade({ type: 'list', for_trade: true })).toBe(false)
  })
})

describe('buildTradeMarkRows', () => {
  it('keeps the last entry per folder and card and drops incomplete ones', () => {
    expect(buildTradeMarkRows([
      { folderId: 'f', cardId: 'c', qty: 1 },
      { folderId: 'f', cardId: 'c', qty: 3 },
      { folderId: 'g', cardId: 'c', qty: -2 },
      { folderId: 'h', cardId: 'c', qty: null },
      { folderId: null, cardId: 'c', qty: 1 },
    ])).toEqual([{ f: 'f', c: 'c', q: 3 }, { f: 'g', c: 'c', q: 0 }, { f: 'h', c: 'c', q: null }])
  })
})

describe('tileTradeQty', () => {
  it('reads the tile placement, or the whole card when only trade_all applies', () => {
    expect(tileTradeQty({ qty: 5 }, { qty: 2, tradeQty: 1, forTrade: false }, false)).toBe(1)
    expect(tileTradeQty({ qty: 5 }, { qty: 2, tradeQty: null, forTrade: true }, false)).toBe(2)
    expect(tileTradeQty({ qty: 5 }, { qty: 2, tradeQty: 0, forTrade: true }, false)).toBe(0)
    expect(tileTradeQty({ qty: 5 }, null, true)).toBe(5)
    expect(tileTradeQty({ qty: 5 }, null, false)).toBe(0)
  })
})

describe('stopOfferingRows', () => {
  it('excludes only where a scope would still offer the copy', () => {
    const rows = stopOfferingRows([
      { folderId: 'marked', cardId: 'c1', folderForTrade: true },
      { folderId: 'plain', cardId: 'c1', folderForTrade: false },
    ])
    expect(rows).toEqual([
      { folderId: 'marked', cardId: 'c1', qty: 0 },
      { folderId: 'plain', cardId: 'c1', qty: null },
    ])
  })

  it('excludes everywhere while the whole collection is offered', () => {
    const rows = stopOfferingRows([{ folderId: 'plain', cardId: 'c1', folderForTrade: false }], true)
    expect(rows[0].qty).toBe(0)
  })
})
