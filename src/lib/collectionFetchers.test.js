import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.stubGlobal('navigator', { onLine: true })

// In-memory stand-ins for "server" (Supabase) and "local" (IDB) state so the
// sync orchestrator's merge behavior can be asserted end-to-end without a
// real database. Mirrors the chainable-stub pattern used in wishlistSync.test.js.
const sbState = { ownedCardsView: [], cardsTable: [], folders: [], folder_cards: [], deck_allocations: [] }
const idbState = { cards: [], meta: new Map(), folders: [], folderCards: null, deckAllocations: null }

function applyFilters(rows, filters) {
  let out = rows
  for (const [col, val] of Object.entries(filters.eq)) out = out.filter(r => r[col] === val)
  for (const [col, vals] of Object.entries(filters.in)) out = out.filter(r => vals.includes(r[col]))
  // Shard bounds — the full-fetch path splits the id space and walks the
  // buckets concurrently.
  for (const [col, val] of Object.entries(filters.gte)) out = out.filter(r => r[col] >= val)
  for (const [col, val] of Object.entries(filters.lt)) out = out.filter(r => r[col] < val)
  for (const [col, val] of Object.entries(filters.gt)) {
    // `id` is the keyset cursor and compares as text; updated_at compares as a
    // timestamp like Postgres would, since the client (JS toISOString) and
    // server format timestamps differently.
    out = col === 'id'
      ? out.filter(r => r[col] > val)
      : out.filter(r => Date.parse(r[col]) > Date.parse(val))
  }
  return out
}

// Counts every request the fake server sees, so tests can assert that the
// sync stopped paging the whole collection on every run.
const requestLog = []

function makeQuery(table) {
  const filters = { eq: {}, gt: {}, gte: {}, lt: {}, in: {} }
  let orderCol = 'id'
  let rowLimit = Infinity
  let wantsCount = false
  let rowRange = null
  let columns = null
  const q = {
    select(cols, opts) {
      if (opts?.count) wantsCount = true
      // Folder reads are projected like PostgREST would, so a missing column
      // (user_id) is missing here too.
      if (table === 'folders' && typeof cols === 'string') columns = cols.split(',')
      return q
    },
    eq(col, val) { filters.eq[col] = val; return q },
    in(col, vals) { filters.in[col] = vals; return q },
    gt(col, val) { filters.gt[col] = val; return q },
    gte(col, val) { filters.gte[col] = val; return q },
    lt(col, val) { filters.lt[col] = val; return q },
    order(col) { if (col) orderCol = col; return q },
    limit(n) { rowLimit = n; return q },
    range(from, to) { rowRange = [from, to + 1]; return q },
    then(resolve, reject) {
      const source = table === 'owned_cards_view' ? sbState.ownedCardsView
        : table === 'cards' ? sbState.cardsTable
        : sbState[table]
      const matched = applyFilters(source, filters)
      const sorted = matched
        .slice().sort((a, b) => (a[orderCol] < b[orderCol] ? -1 : a[orderCol] > b[orderCol] ? 1 : 0))
      const sliced = rowRange ? sorted.slice(...rowRange) : sorted.slice(0, rowLimit)
      const rows = columns
        ? sliced.map(r => Object.fromEntries(columns.filter(c => c in r).map(c => [c, r[c]])))
        : sliced
      // A count request asks for the total via Content-Range with limit=0, so
      // it carries the full count but no rows.
      requestLog.push({ table, kind: wantsCount ? 'count' : 'rows' })
      if (wantsCount) {
        return Promise.resolve({ data: rows, count: matched.length, error: null }).then(resolve, reject)
      }
      return Promise.resolve({ data: rows, error: null }).then(resolve, reject)
    },
  }
  return q
}

vi.mock('./supabase', () => ({ sb: { from: (t) => makeQuery(t) } }))

vi.mock('./db', () => ({
  getMeta: vi.fn(async (key) => idbState.meta.get(key) ?? null),
  setMeta: vi.fn(async (key, value) => { idbState.meta.set(key, value) }),
  getLocalCards: vi.fn(async (userId) => idbState.cards.filter(c => c.user_id === userId)),
  getCardsByIds: vi.fn(async (ids) => idbState.cards.filter(c => (ids || []).includes(c.id))),
  putCards: vi.fn(async (cards) => {
    for (const card of cards || []) {
      const i = idbState.cards.findIndex(c => c.id === card.id)
      if (i >= 0) idbState.cards[i] = card
      else idbState.cards.push(card)
    }
  }),
  deleteCard: vi.fn(async (id) => {
    idbState.cards = idbState.cards.filter(c => c.id !== id)
  }),
  deleteAllCards: vi.fn(async (userId) => {
    idbState.cards = idbState.cards.filter(c => c.user_id !== userId)
  }),
  mergeFolders: vi.fn(async (folders) => {
    for (const folder of folders) {
      const i = idbState.folders.findIndex(f => f.id === folder.id)
      if (i >= 0) idbState.folders[i] = { ...idbState.folders[i], ...folder }
      else idbState.folders.push(folder)
    }
  }),
  getLocalFolders: vi.fn(async (userId) => idbState.folders.filter(f => f.user_id === userId)),
  deleteFolder: vi.fn(async (id) => { idbState.folders = idbState.folders.filter(f => f.id !== id) }),
  replaceLocalFolderCards: vi.fn(async (ids, rows) => { idbState.folderCards = { ids, rows } }),
  replaceDeckAllocations: vi.fn(async (ids, rows) => { idbState.deckAllocations = { ids, rows } }),
}))

import { computeIdsToDelete, isIncompleteCachedCard, syncOwnedCards, fetchCollectionCards, loadOwnedCardsByIds, refreshLocalCollection } from './collectionFetchers'

const USER = 'user-1'

beforeEach(() => {
  sbState.ownedCardsView = []
  sbState.cardsTable = []
  sbState.folders = []
  sbState.folder_cards = []
  sbState.deck_allocations = []
  idbState.cards = []
  idbState.meta = new Map()
  idbState.folders = []
  idbState.folderCards = null
  idbState.deckAllocations = null
  requestLog.length = 0
})

describe('computeIdsToDelete', () => {
  it('returns ids present locally but absent from the fresh set', () => {
    const local = new Set(['a', 'b', 'c'])
    const fresh = new Set(['a', 'c'])
    expect(computeIdsToDelete(local, fresh)).toEqual(['b'])
  })

  it('returns an empty array when nothing was removed', () => {
    const local = new Set(['a', 'b'])
    const fresh = new Set(['a', 'b', 'c'])
    expect(computeIdsToDelete(local, fresh)).toEqual([])
  })
})

describe('syncOwnedCards', () => {
  it('does a full fetch and seeds IDB on first sync (no cursor yet)', async () => {
    sbState.ownedCardsView = [
      { id: 'c1', user_id: USER, name: 'Forest', updated_at: '2026-01-01T00:00:00Z' },
      { id: 'c2', user_id: USER, name: 'Sol Ring', updated_at: '2026-01-01T00:00:00Z' },
    ]
    sbState.cardsTable = [
      { id: 'c1', user_id: USER },
      { id: 'c2', user_id: USER },
    ]

    const result = await syncOwnedCards(USER)

    expect(result.map(c => c.id).sort()).toEqual(['c1', 'c2'])
    expect(idbState.cards.map(c => c.id).sort()).toEqual(['c1', 'c2'])
    // The cursor must be the newest *server* timestamp seen, not the device
    // clock — a fast client clock would otherwise skip other devices' writes.
    expect(idbState.meta.get(`cards_synced_at:${USER}`)).toBe('2026-01-01T00:00:00Z')
  })

  // Collections bigger than one page used to be fetched with OFFSET, which
  // re-scans (and re-joins card_prints for) every skipped row — deep pages hit
  // the statement timeout and the sync died with a 500. Paging must seek on the
  // last id read instead, and must still return every row.
  it('walks a multi-page collection by keyset without dropping rows', async () => {
    const total = 2500
    sbState.ownedCardsView = Array.from({ length: total }, (_, i) => ({
      id: `c${String(i).padStart(5, '0')}`,
      user_id: USER,
      name: `Card ${i}`,
      updated_at: '2026-01-01T00:00:00Z',
    }))
    sbState.cardsTable = sbState.ownedCardsView.map(c => ({ id: c.id, user_id: c.user_id }))

    const result = await syncOwnedCards(USER)

    expect(result).toHaveLength(total)
    expect(new Set(result.map(c => c.id)).size).toBe(total)
    expect(idbState.cards).toHaveLength(total)
  })

  it('stores no cursor after a first sync of an empty collection', async () => {
    sbState.ownedCardsView = []
    sbState.cardsTable = []

    const result = await syncOwnedCards(USER)

    expect(result).toEqual([])
    expect(idbState.meta.get(`cards_synced_at:${USER}`)).toBeUndefined()
  })

  it('only fetches rows changed since the cursor on a later sync', async () => {
    idbState.meta.set(`cards_synced_at:${USER}`, '2026-01-01T00:00:00Z')
    idbState.cards = [
      { id: 'c1', user_id: USER, name: 'Forest', qty: 1 },
      { id: 'c2', user_id: USER, name: 'Sol Ring', qty: 1 },
    ]
    // Only c2's qty changed server-side; c1 is untouched (and deliberately
    // absent from ownedCardsView to prove it isn't re-fetched).
    sbState.ownedCardsView = [
      { id: 'c2', user_id: USER, name: 'Sol Ring', qty: 2, updated_at: '2026-02-01T00:00:00Z' },
    ]
    sbState.cardsTable = [
      { id: 'c1', user_id: USER },
      { id: 'c2', user_id: USER },
    ]

    const result = await syncOwnedCards(USER)

    const byId = Object.fromEntries(result.map(c => [c.id, c]))
    expect(byId.c1.qty).toBe(1) // untouched, preserved from IDB
    expect(byId.c2.qty).toBe(2) // merged in from the incremental fetch
    // Cursor advances to the newest updated_at that was actually fetched.
    expect(idbState.meta.get(`cards_synced_at:${USER}`)).toBe('2026-02-01T00:00:00Z')
  })

  it('picks up a row whose updated_at falls just before the cursor (overlap window)', async () => {
    // A write committed on another device after our last fetch can carry an
    // updated_at slightly *below* the stored cursor (in-flight transaction,
    // shared timestamps). The overlap re-queries that window so it still lands.
    idbState.meta.set(`cards_synced_at:${USER}`, '2026-01-01T00:10:00.000Z')
    idbState.cards = [{ id: 'c1', user_id: USER, name: 'Forest', qty: 1 }]
    sbState.ownedCardsView = [
      { id: 'c1', user_id: USER, name: 'Forest', qty: 3, updated_at: '2026-01-01T00:07:00.000Z' },
    ]
    sbState.cardsTable = [{ id: 'c1', user_id: USER }]

    const result = await syncOwnedCards(USER)

    expect(result[0].qty).toBe(3)
    // The cursor never regresses below its previous value, even though the
    // overlap fetch only saw an older timestamp.
    expect(idbState.meta.get(`cards_synced_at:${USER}`)).toBe('2026-01-01T00:10:00.000Z')
  })

  it('keeps the cursor unchanged when nothing changed server-side', async () => {
    idbState.meta.set(`cards_synced_at:${USER}`, '2026-01-01T00:00:00.000Z')
    idbState.cards = [{ id: 'c1', user_id: USER, name: 'Forest', qty: 1 }]
    sbState.ownedCardsView = []
    sbState.cardsTable = [{ id: 'c1', user_id: USER }]

    await syncOwnedCards(USER)

    expect(idbState.meta.get(`cards_synced_at:${USER}`)).toBe('2026-01-01T00:00:00.000Z')
  })

  it('removes cards that were deleted server-side (hard delete has no updated_at trace)', async () => {
    idbState.meta.set(`cards_synced_at:${USER}`, '2026-01-01T00:00:00Z')
    idbState.cards = [
      { id: 'c1', user_id: USER, name: 'Forest' },
      { id: 'c2', user_id: USER, name: 'Sol Ring' },
    ]
    sbState.ownedCardsView = [] // nothing changed
    sbState.cardsTable = [{ id: 'c1', user_id: USER }] // c2 no longer exists server-side

    const result = await syncOwnedCards(USER)

    expect(result.map(c => c.id)).toEqual(['c1'])
  })

  // The id scan pages the entire `cards` table — a round trip per 1000 cards on
  // every single sync, which dominated Home's load time. A count comparison
  // gates it: inserts arrive via the updated_at fetch, so post-merge local size
  // can only exceed the server's when something was deleted.
  it('skips the full id scan when the server count matches after merging', async () => {
    idbState.meta.set(`cards_synced_at:${USER}`, '2026-01-01T00:00:00Z')
    idbState.cards = [
      { id: 'c1', user_id: USER, name: 'Forest' },
      { id: 'c2', user_id: USER, name: 'Sol Ring' },
    ]
    sbState.ownedCardsView = [
      { id: 'c3', user_id: USER, name: 'Island', updated_at: '2026-02-01T00:00:00Z' },
    ]
    sbState.cardsTable = [
      { id: 'c1', user_id: USER }, { id: 'c2', user_id: USER }, { id: 'c3', user_id: USER },
    ]

    const result = await syncOwnedCards(USER)

    expect(result.map(c => c.id).sort()).toEqual(['c1', 'c2', 'c3'])
    expect(requestLog.filter(r => r.kind === 'count')).toHaveLength(1)
    // No row-fetch against `cards` — that's the id scan we're avoiding.
    expect(requestLog.filter(r => r.table === 'cards' && r.kind === 'rows')).toHaveLength(0)
  })

  it('still runs the id scan when the server count is short', async () => {
    idbState.meta.set(`cards_synced_at:${USER}`, '2026-01-01T00:00:00Z')
    idbState.cards = [
      { id: 'c1', user_id: USER, name: 'Forest' },
      { id: 'c2', user_id: USER, name: 'Sol Ring' },
    ]
    sbState.ownedCardsView = []
    sbState.cardsTable = [{ id: 'c1', user_id: USER }]

    const result = await syncOwnedCards(USER)

    expect(result.map(c => c.id)).toEqual(['c1'])
    expect(requestLog.filter(r => r.table === 'cards' && r.kind === 'rows').length).toBeGreaterThan(0)
  })

  it('detects a delete that happened alongside an insert', async () => {
    idbState.meta.set(`cards_synced_at:${USER}`, '2026-01-01T00:00:00Z')
    idbState.cards = [
      { id: 'c1', user_id: USER, name: 'Forest' },
      { id: 'c2', user_id: USER, name: 'Sol Ring' },
    ]
    // c2 deleted, c3 added — the server count is unchanged, but the local set
    // grows by the insert, so the sizes still disagree.
    sbState.ownedCardsView = [
      { id: 'c3', user_id: USER, name: 'Island', updated_at: '2026-02-01T00:00:00Z' },
    ]
    sbState.cardsTable = [{ id: 'c1', user_id: USER }, { id: 'c3', user_id: USER }]

    const result = await syncOwnedCards(USER)

    expect(result.map(c => c.id).sort()).toEqual(['c1', 'c3'])
  })

  it('fetchCollectionCards delegates to the same incremental sync', async () => {
    sbState.ownedCardsView = [{ id: 'c1', user_id: USER, name: 'Forest', updated_at: '2026-01-01T00:00:00Z' }]
    sbState.cardsTable = [{ id: 'c1', user_id: USER }]

    const result = await fetchCollectionCards(USER)
    expect(result.map(c => c.id)).toEqual(['c1'])
  })
})

describe('loadOwnedCardsByIds', () => {
  it('resolves entirely from IDB when the cache already has every card', async () => {
    idbState.cards = [
      { id: 'c1', user_id: USER, name: 'Forest' },
      { id: 'c2', user_id: USER, name: 'Sol Ring' },
    ]

    const rows = await loadOwnedCardsByIds(USER, ['c1', 'c2'])

    expect(rows.map(r => r.id)).toEqual(['c1', 'c2'])
    // No round trip: this runs on every binder reconcile.
    expect(requestLog).toHaveLength(0)
  })

  it('fetches the cards IDB has never seen instead of dropping them', async () => {
    // The bug: a binder reconcile pulls fresh placements from Supabase, joins
    // them against IDB alone, and renders empty because the scanner had written
    // the cards to Supabase only.
    idbState.cards = [{ id: 'c1', user_id: USER, name: 'Forest' }]
    sbState.ownedCardsView = [
      { id: 'c2', user_id: USER, name: 'Sol Ring' },
      { id: 'c3', user_id: USER, name: 'Arcane Signet' },
    ]

    const rows = await loadOwnedCardsByIds(USER, ['c1', 'c2', 'c3'])

    expect(rows.map(r => r.id)).toEqual(['c1', 'c2', 'c3'])
  })

  it('writes the fetched rows through so the next paint is local', async () => {
    idbState.cards = []
    sbState.ownedCardsView = [{ id: 'c2', user_id: USER, name: 'Sol Ring' }]

    await loadOwnedCardsByIds(USER, ['c2'])
    expect(idbState.cards.map(c => c.id)).toEqual(['c2'])

    requestLog.length = 0
    await loadOwnedCardsByIds(USER, ['c2'])
    expect(requestLog).toHaveLength(0)
  })

  it('preserves the caller-supplied id order', async () => {
    idbState.cards = [{ id: 'c3', user_id: USER, name: 'Arcane Signet' }]
    sbState.ownedCardsView = [{ id: 'c1', user_id: USER, name: 'Forest' }]

    const rows = await loadOwnedCardsByIds(USER, ['c1', 'c3'])
    expect(rows.map(r => r.id)).toEqual(['c1', 'c3'])
  })

  it('never returns another user\u2019s rows', async () => {
    sbState.ownedCardsView = [{ id: 'c9', user_id: 'someone-else', name: 'Black Lotus' }]

    const rows = await loadOwnedCardsByIds(USER, ['c9'])
    expect(rows).toEqual([])
  })

  it('deduplicates repeated ids', async () => {
    idbState.cards = [{ id: 'c1', user_id: USER, name: 'Forest' }]

    const rows = await loadOwnedCardsByIds(USER, ['c1', 'c1', 'c1'])
    expect(rows.map(r => r.id)).toEqual(['c1'])
  })

  it('falls back to the local rows when the fetch fails, rather than returning none', async () => {
    idbState.cards = [{ id: 'c1', user_id: USER, name: 'Forest' }]
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('navigator', { onLine: false })
    try {
      const rows = await loadOwnedCardsByIds(USER, ['c1', 'missing'])
      expect(rows.map(r => r.id)).toEqual(['c1'])
    } finally {
      vi.stubGlobal('navigator', { onLine: true })
      warn.mockRestore()
    }
  })

  it('short-circuits on empty input', async () => {
    expect(await loadOwnedCardsByIds(USER, [])).toEqual([])
    expect(await loadOwnedCardsByIds(USER, null)).toEqual([])
    expect(requestLog).toHaveLength(0)
  })
})

describe('incomplete cached card repair', () => {
  it('treats a row as incomplete only when a full-row column is missing, not null', () => {
    expect(isIncompleteCachedCard({ id: 'a', condition: null, language: null, purchase_price: null })).toBe(false)
    expect(isIncompleteCachedCard({ id: 'a', qty: 1 })).toBe(true)
  })

  it('refetches incomplete rows in full without moving the cursor', async () => {
    const cursor = '2026-03-01T00:00:00Z'
    idbState.meta.set(`cards_synced_at:${USER}`, cursor)
    idbState.cards = [
      // Written by an old placement snapshot: no condition/language/purchase_price.
      { id: 'c1', user_id: USER, name: 'Sol Ring', qty: 1 },
      { id: 'c2', user_id: USER, name: 'Forest', qty: 1, condition: 'near_mint', language: 'en', purchase_price: 0.1 },
    ]
    sbState.ownedCardsView = [
      { id: 'c1', user_id: USER, name: 'Sol Ring', qty: 1, condition: 'lightly_played', language: 'de', purchase_price: 2, updated_at: '2026-01-01T00:00:00Z' },
      { id: 'c2', user_id: USER, name: 'Forest', qty: 1, condition: 'near_mint', language: 'en', purchase_price: 0.1, updated_at: '2026-01-01T00:00:00Z' },
    ]
    sbState.cardsTable = [{ id: 'c1', user_id: USER }, { id: 'c2', user_id: USER }]

    const result = await syncOwnedCards(USER)

    const byId = Object.fromEntries(result.map(c => [c.id, c]))
    expect(byId.c1).toMatchObject({ condition: 'lightly_played', language: 'de', purchase_price: 2 })
    expect(idbState.meta.get(`cards_synced_at:${USER}`)).toBe(cursor)
  })

  it('sends no repair request when every cached row is complete', async () => {
    idbState.meta.set(`cards_synced_at:${USER}`, '2026-03-01T00:00:00Z')
    idbState.cards = [{ id: 'c1', user_id: USER, name: 'Forest', qty: 1, condition: null, language: 'en', purchase_price: 0 }]
    sbState.ownedCardsView = [{ id: 'c1', user_id: USER, name: 'Forest', qty: 1, condition: null, language: 'en', purchase_price: 0, updated_at: '2026-01-01T00:00:00Z' }]
    sbState.cardsTable = [{ id: 'c1', user_id: USER }]

    await syncOwnedCards(USER)

    // Only the incremental read touches the view; no repair round trip.
    expect(requestLog.filter(r => r.table === 'owned_cards_view' && r.kind === 'rows')).toHaveLength(1)
  })
})

describe('refreshLocalCollection', () => {
  it('fills an empty cache with the cards, folders and placements of this account', async () => {
    sbState.ownedCardsView = [{ id: 'c1', user_id: USER, name: 'Sol Ring', qty: 1, condition: 'near_mint', language: 'en', purchase_price: 1, updated_at: '2026-01-01T00:00:00Z' }]
    sbState.cardsTable = [{ id: 'c1', user_id: USER }]
    sbState.folders = [
      { id: 'b1', user_id: USER, name: 'Binder', type: 'binder', description: '{}' },
      { id: 'd1', user_id: USER, name: 'Deck', type: 'deck', description: '{}' },
      { id: 'g1', user_id: USER, name: 'Group', type: 'binder', description: '{"isGroup":true}' },
    ]
    sbState.folder_cards = [{ id: 'fc1', folder_id: 'b1', card_id: 'c1', qty: 1 }]
    sbState.deck_allocations = [{ id: 'da1', deck_id: 'd1', card_id: 'c1', qty: 1, user_id: USER }]

    const snapshot = await refreshLocalCollection(USER)

    expect(snapshot.cards.map(c => c.id)).toEqual(['c1'])
    expect(snapshot.folderCards).toEqual(sbState.folder_cards)
    expect(idbState.cards.map(c => c.id)).toEqual(['c1'])
    // The folder projection has no user_id; the IDB index needs one.
    expect(idbState.folders.map(f => [f.id, f.user_id])).toEqual([['b1', USER], ['d1', USER]])
    expect(idbState.folderCards).toEqual({ ids: ['b1'], rows: sbState.folder_cards })
    expect(idbState.deckAllocations).toEqual({ ids: ['d1'], rows: sbState.deck_allocations })
  })

  it('drops cached folders the server no longer has, but keeps group containers', async () => {
    idbState.folders = [
      { id: 'gone', user_id: USER, name: 'Deleted elsewhere', type: 'binder', description: '{}' },
      { id: 'grp', user_id: USER, name: 'Group', type: 'binder', description: '{"isGroup":true}' },
      { id: 'b1', user_id: USER, name: 'Binder', type: 'binder', description: '{}' },
    ]
    sbState.folders = [{ id: 'b1', user_id: USER, name: 'Binder', type: 'binder', description: '{}' }]

    const snapshot = await refreshLocalCollection(USER)

    expect(idbState.folders.map(f => f.id).sort()).toEqual(['b1', 'grp'])
    expect(snapshot.folders.map(f => f.id)).toEqual(['b1'])
  })
})
