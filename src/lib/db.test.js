// fake-indexeddb/auto must be imported before db.js so idb's openDB sees the
// polyfilled globals.
import 'fake-indexeddb/auto'
import { describe, it, expect } from 'vitest'
import { getMeta, setMeta, getCardsByIds, getLocalFolders, putCards, putFolders, mergeCardsIfPresent, mergeFolders, getDeckCards, putDeckCards, replaceDeckCards, deleteDeckCardsLocal, _simulateExternalConnectionClose } from './db'

describe('IDB connection recovery', () => {
  it('reads and writes through the meta store', async () => {
    await setMeta('probe-key', 'probe-value')
    expect(await getMeta('probe-key')).toBe('probe-value')
  })

  // Browsers close IDB connections behind backgrounded tabs (Android under
  // memory pressure especially). The cached handle then throws "Failed to
  // execute 'transaction' on 'IDBDatabase': The database connection is
  // closing" on every call until reload — seen live in the Build Assistant.
  // The db layer must detect the dead handle and reopen transparently.
  it('recovers after the browser closes the connection externally', async () => {
    await setMeta('survives-close', 'yes')

    await _simulateExternalConnectionClose()

    expect(await getMeta('survives-close')).toBe('yes')
    // Writes must recover too, not just reads.
    await setMeta('post-close-write', 'ok')
    expect(await getMeta('post-close-write')).toBe('ok')
  })

  it('recovers repeatedly, not just once', async () => {
    for (let i = 0; i < 3; i++) {
      await _simulateExternalConnectionClose()
      await setMeta(`round-${i}`, i)
      expect(await getMeta(`round-${i}`)).toBe(i)
    }
  })
})

describe('deleteDeckCardsLocal', () => {
  // Bulk sibling of deleteDeckCardLocal — Build Assistant "Cut all" removes
  // the whole batch in one transaction instead of one delete per card.
  it('deletes only the given ids in one call', async () => {
    const deckId = 'deck-bulk-delete'
    await putDeckCards([
      { id: 'dc-1', deck_id: deckId, name: 'Cut me' },
      { id: 'dc-2', deck_id: deckId, name: 'Cut me too' },
      { id: 'dc-3', deck_id: deckId, name: 'Keep me' },
    ])

    await deleteDeckCardsLocal(['dc-1', 'dc-2'])

    const remaining = await getDeckCards(deckId)
    expect(remaining.map(r => r.id)).toEqual(['dc-3'])
  })

  it('is a no-op for an empty or missing id list', async () => {
    const deckId = 'deck-bulk-noop'
    await putDeckCards([{ id: 'dc-keep', deck_id: deckId, name: 'Stays' }])
    await deleteDeckCardsLocal([])
    await deleteDeckCardsLocal(undefined)
    expect((await getDeckCards(deckId)).map(r => r.id)).toEqual(['dc-keep'])
  })
})

describe('replaceDeckCards', () => {
  // DeckBuilder seeds its first paint from this store, so a row the server no
  // longer returns has to leave it. putDeckCards merges, which meant a card
  // deleted on another device stayed cached and reappeared as a ghost on every
  // subsequent open — local deletes prune, cross-device ones never did.
  it('drops cached rows the authoritative fetch no longer returns', async () => {
    const deckId = 'deck-reconcile'
    await putDeckCards([
      { id: 'dc-a', deck_id: deckId, name: 'Still there' },
      { id: 'dc-gone', deck_id: deckId, name: 'Deleted on another device' },
    ])

    await replaceDeckCards(deckId, [
      { id: 'dc-a', deck_id: deckId, name: 'Still there' },
      { id: 'dc-new', deck_id: deckId, name: 'Added on another device' },
    ])

    const rows = await getDeckCards(deckId)
    expect(rows.map(r => r.id).sort()).toEqual(['dc-a', 'dc-new'])
  })

  it('leaves other decks alone', async () => {
    const other = 'deck-reconcile-other'
    await putDeckCards([{ id: 'dc-other', deck_id: other, name: 'Untouched' }])
    await replaceDeckCards('deck-reconcile-empty', [])
    expect((await getDeckCards(other)).map(r => r.id)).toEqual(['dc-other'])
  })

  // An emptied deck must clear, not silently keep its last known contents.
  it('clears a deck whose fetch came back empty', async () => {
    const deckId = 'deck-reconcile-cleared'
    await putDeckCards([{ id: 'dc-x', deck_id: deckId, name: 'Removed' }])
    await replaceDeckCards(deckId, [])
    expect(await getDeckCards(deckId)).toEqual([])
  })
})

// Placement snapshots read ~15 columns of owned_cards_view. They used to be
// written back with a whole-record put, which stripped condition, language and
// purchase_price from the cached card — and the cursor sync never rewrites a
// row whose updated_at is unchanged, so the damage stayed.
describe('mergeCardsIfPresent', () => {
  it('keeps the cached columns a partial projection lacks', async () => {
    await putCards([{ id: 'm1', user_id: 'u-merge', name: 'Sol Ring', qty: 1, condition: 'near_mint', language: 'en', purchase_price: 1.5 }])

    await mergeCardsIfPresent([{ id: 'm1', user_id: 'u-merge', name: 'Sol Ring', qty: 2 }])

    const [row] = await getCardsByIds(['m1'])
    expect(row).toMatchObject({ qty: 2, condition: 'near_mint', language: 'en', purchase_price: 1.5 })
  })

  it('never inserts a card the cache does not hold', async () => {
    await mergeCardsIfPresent([{ id: 'm-new', user_id: 'u-merge', name: 'Forest', qty: 1 }])
    expect(await getCardsByIds(['m-new'])).toEqual([])
  })
})

describe('mergeFolders', () => {
  it('keeps cached folder columns and inserts folders the cache lacks', async () => {
    await putFolders([{ id: 'f1', user_id: 'u-mf', name: 'Old', type: 'deck', description: '{}', updated_at: '2026-01-01T00:00:00Z' }])

    await mergeFolders([
      { id: 'f1', user_id: 'u-mf', name: 'New', type: 'deck', description: '{}' },
      { id: 'f2', user_id: 'u-mf', name: 'Binder', type: 'binder', description: null },
    ])

    const byId = Object.fromEntries((await getLocalFolders('u-mf')).map(f => [f.id, f]))
    expect(byId.f1).toMatchObject({ name: 'New', updated_at: '2026-01-01T00:00:00Z' })
    expect(byId.f2).toMatchObject({ name: 'Binder' })
  })
})
