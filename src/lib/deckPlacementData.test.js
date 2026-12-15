import { describe, it, expect, vi, beforeEach } from 'vitest'

// Minimal chainable Supabase stand-in: every awaited query is logged, and
// rows come from `tables`, filtered by eq/in.
const tables = { owned_cards_view: [], folders: [], folder_cards: [], deck_allocations: [] }
const requests = []

function query(table) {
  const eq = {}
  const inn = {}
  const q = {
    select() { return q },
    eq(col, val) { eq[col] = val; return q },
    in(col, vals) { inn[col] = vals; return q },
    then(resolve, reject) {
      requests.push(table)
      let rows = tables[table]
      for (const [col, val] of Object.entries(eq)) rows = rows.filter(r => r[col] === val)
      for (const [col, vals] of Object.entries(inn)) rows = rows.filter(r => vals.includes(r[col]))
      return Promise.resolve({ data: rows, error: null }).then(resolve, reject)
    },
  }
  return q
}

vi.mock('./supabase', () => ({ sb: { from: table => query(table) } }))

const db = vi.hoisted(() => ({
  mergeCardsIfPresent: vi.fn(async () => {}),
  mergeFolders: vi.fn(async () => {}),
  putCards: vi.fn(async () => {}),
  putFolders: vi.fn(async () => {}),
}))
vi.mock('./db', () => ({
  getAllDeckAllocationsForUser: vi.fn(async () => []),
  getAllLocalFolderCards: vi.fn(async () => []),
  getLocalCards: vi.fn(async () => []),
  getLocalFolders: vi.fn(async () => []),
  deleteDeckAllocationsByCardIds: vi.fn(async () => {}),
  deleteFolderCardsByCardIds: vi.fn(async () => {}),
  putDeckAllocations: vi.fn(async () => {}),
  putFolderCards: vi.fn(async () => {}),
  replaceDeckAllocations: vi.fn(async () => {}),
  replaceLocalFolderCards: vi.fn(async () => {}),
  ...db,
}))

import { createOwnedPrintingCandidateSession, refreshRemotePlacementSnapshot } from './deckPlacementData'

const USER = 'u1'

beforeEach(() => {
  requests.length = 0
  vi.clearAllMocks()
  tables.owned_cards_view = [
    { id: 'c1', user_id: USER, name: 'Sol Ring', qty: 2 },
    { id: 'c2', user_id: USER, name: 'Arcane Signet', qty: 1 },
  ]
  tables.folders = [{ id: 'b1', user_id: USER, name: 'Binder', type: 'binder', description: null }]
  tables.folder_cards = [
    { id: 'fc1', folder_id: 'b1', card_id: 'c1', qty: 2 },
    { id: 'fc2', folder_id: 'b1', card_id: 'c2', qty: 1 },
  ]
  tables.deck_allocations = []
})

describe('refreshRemotePlacementSnapshot', () => {
  it('merges its partial rows into the cache instead of replacing cached cards', async () => {
    await refreshRemotePlacementSnapshot(USER, { names: ['Sol Ring'] })
    expect(db.mergeCardsIfPresent).toHaveBeenCalledWith([tables.owned_cards_view[0]])
    expect(db.mergeFolders).toHaveBeenCalledWith(tables.folders)
    expect(db.putCards).not.toHaveBeenCalled()
    expect(db.putFolders).not.toHaveBeenCalled()
  })
})

describe('createOwnedPrintingCandidateSession', () => {
  it('reads folders once and each name once across an Auto Build run', async () => {
    const lookup = createOwnedPrintingCandidateSession(USER)

    const fill = await lookup(['Sol Ring'])
    expect(fill.get('sol ring')).toHaveLength(1)
    expect(fill.get('sol ring')[0]).toMatchObject({ id: 'c1', binderQty: 2 })
    const afterFill = requests.length

    // A later pass asks for one new name and one the fill already resolved.
    const pass = await lookup(['Sol Ring', 'Arcane Signet', 'Lightning Greaves'])
    expect(pass.get('arcane signet')[0]).toMatchObject({ id: 'c2', binderQty: 1 })
    expect(pass.get('lightning greaves')).toEqual([])
    expect(pass.get('sol ring')[0].id).toBe('c1')

    const passRequests = requests.slice(afterFill)
    expect(passRequests).not.toContain('folders')
    expect(requests.filter(t => t === 'folders')).toHaveLength(1)

    // Everything already answered: no request at all.
    const before = requests.length
    await lookup(['arcane signet', 'Sol Ring'])
    expect(requests.length).toBe(before)
  })
})
