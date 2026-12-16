import { beforeEach, describe, expect, it, vi } from 'vitest'

// A tiny PostgREST stand-in: records every insert/delete and answers inserts
// from `responses[table]` (a value, or an error to fail that table's insert).
const calls = []
const failInsert = new Set()
function from(table) {
  return {
    insert(payload) {
      calls.push({ op: 'insert', table, payload })
      const error = failInsert.has(table) ? { message: `${table} insert failed` } : null
      const data = table === 'folders' ? { id: 'new-deck', ...payload } : null
      const result = { data, error }
      return {
        select: () => ({ single: async () => result }),
        then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
      }
    },
    delete() {
      const q = { eq: () => q, then: r => Promise.resolve({ error: null }).then(r) }
      calls.push({ op: 'delete', table })
      return q
    },
  }
}

vi.mock('./supabase', () => ({ sb: { from: (...a) => from(...a) } }))
vi.mock('./deckDuplicate', async importOriginal => ({
  ...(await importOriginal()),
  getNextCopyDeckName: async (_user, base, suffix) => `${base} ${suffix} 1`,
}))
vi.mock('./deckHistory', () => ({ logDeckChange: vi.fn() }))
vi.mock('./deckBuilderWrites', async importOriginal => ({
  ...(await importOriginal()),
  requireCardPrintIds: async rows => rows.map(r => ({ ...r, card_print_id: `print-${r.name}` })),
}))
const prepare = vi.fn()
vi.mock('./deckAutomaticRows', () => ({ prepareAutomaticDeckRows: (...a) => prepare(...a) }))

const { saveTunedDeckCopy, categoriesFromRows } = await import('./tunedDeckCopy')

const resolved = (name, type_line) => ({
  sfCard: { name, type_line },
  row: { id: `tmp-${name}`, name, type_line, qty: 1, foil: false, board: 'main', is_commander: false, scryfall_id: `sf-${name}` },
})

beforeEach(() => {
  calls.length = 0
  failInsert.clear()
  prepare.mockReset()
})

describe('categoriesFromRows', () => {
  it('collects one category per id, falling back to a name key', () => {
    expect(categoriesFromRows([
      { name: 'A', category_id: 'c1', category_name: 'Ramp', category_sort_order: 2 },
      { name: 'B', category_id: 'c1', category_name: 'Ramp', category_sort_order: 2 },
      { name: 'C', category_name: 'Wincons' },
      { name: 'D' },
    ])).toEqual([
      { id: 'c1', name: 'Ramp', sort_order: 2 },
      { id: 'name:wincons', name: 'Wincons', sort_order: 0 },
    ])
  })
})

describe('saveTunedDeckCopy', () => {
  const sourceRows = [
    { id: 'cmd', name: 'Some Commander', qty: 1, is_commander: true, board: 'main', user_id: 'owner', deck_id: 'src', card_print_id: 'p-cmd' },
    { id: 'tomb', name: 'Ancient Tomb', qty: 1, board: 'main', user_id: 'owner', deck_id: 'src', card_print_id: 'p-tomb', category_id: 'c1' },
    { id: 'sol', name: 'Sol Ring', qty: 1, board: 'main', user_id: 'owner', deck_id: 'src', card_print_id: 'p-sol', category_id: 'c1' },
  ]
  const swaps = [{ id: 'tomb', out: { name: 'Ancient Tomb' }, in: { name: 'Watery Grave' } }]

  it('writes a private copy owned by the viewer, marked as copied from the source', async () => {
    prepare.mockResolvedValue({ prepared: [resolved('Watery Grave', 'Land — Island Swamp')], skippedNames: [] })
    const saved = await saveTunedDeckCopy({
      userId: 'viewer', priceSource: 'cardmarket_trend', sourceRows,
      sourceCategories: [{ id: 'c1', name: 'Ramp', sort_order: 0 }],
      sourceName: 'Their Deck', sourceMeta: {
        format: 'commander', is_public: true, bracket: 4, bracketManual: true,
        linked_deck_id: 'collection-deck', sync_state: { version: 1 },
      },
      swaps, goal: 'down', target: 3, copiedFrom: 'src',
    })
    expect(saved).toEqual({ id: 'new-deck', name: 'Their Deck tuned 1' })

    const folder = calls.find(c => c.table === 'folders' && c.op === 'insert').payload
    expect(folder.user_id).toBe('viewer')
    expect(folder.type).toBe('builder_deck')
    expect(calls.map(c => c.table)).toEqual(['folders', 'deck_categories', 'deck_cards'])
    const meta = JSON.parse(folder.description)
    expect(meta.is_public).toBe(false)
    expect(meta.copiedFrom).toBe('src')
    expect(meta).not.toHaveProperty('bracket')
    expect(meta).not.toHaveProperty('linked_deck_id')
    expect(meta).not.toHaveProperty('sync_state')

    const cards = calls.find(c => c.table === 'deck_cards' && c.op === 'insert').payload
    // deck_cards rows carry the printing, not the name (names come from card_prints).
    expect(cards.map(r => r.card_print_id).sort()).toEqual(['p-cmd', 'p-sol', 'print-Watery Grave'])
    expect(cards.every(r => r.user_id === 'viewer' && r.deck_id === 'new-deck')).toBe(true)
    // The kept card follows its category into the copy's own category row.
    const cats = calls.find(c => c.table === 'deck_categories' && c.op === 'insert').payload
    const ramp = cats.find(c => c.name === 'Ramp')
    expect(cards.find(r => r.card_print_id === 'p-sol').category_id).toBe(ramp.id)
    expect(calls.some(c => c.op === 'delete')).toBe(false)
  })

  it('tunes a collection deck without inheriting its builder link or writing to inventory', async () => {
    prepare.mockResolvedValue({ prepared: [resolved('Watery Grave', 'Land')], skippedNames: [] })
    await saveTunedDeckCopy({
      userId: 'owner', sourceRows, sourceName: 'Paper Commander', swaps, goal: 'stronger',
      sourceMeta: { format: 'commander', is_public: true, linked_builder_id: 'builder', sync_state: { version: 1 } },
    })
    const folder = calls.find(c => c.table === 'folders').payload
    expect(folder.type).toBe('builder_deck')
    const meta = JSON.parse(folder.description)
    expect(meta.is_public).toBe(false)
    expect(meta).not.toHaveProperty('linked_builder_id')
    expect(meta).not.toHaveProperty('sync_state')
    expect(calls.every(c => c.op === 'insert' && ['folders', 'deck_cards', 'deck_categories'].includes(c.table))).toBe(true)
    expect(calls.find(c => c.table === 'deck_cards').payload.every(row => row.deck_id === 'new-deck')).toBe(true)
  })

  it('offers only the reviewed binder printing to the resolver and buys another copy for owned elsewhere', async () => {
    const binderCard = { name: 'Watery Grave', scryfall_id: 'sf-grave', card_print_id: 'p-grave', foil: true }
    prepare.mockResolvedValue({
      prepared: [resolved('Watery Grave', 'Land'), resolved('Mind Stone', 'Artifact')], skippedNames: [],
    })
    await saveTunedDeckCopy({
      userId: 'owner', sourceRows, sourceName: 'Linked deck', goal: 'down', target: 3,
      sourceMeta: { linked_deck_id: 'collection-deck', sync_state: { version: 1 } },
      swaps: [
        { id: 'tomb', in: { name: 'Watery Grave', owned: true, cand: { card: binderCard } } },
        { id: 'sol', in: { name: 'Mind Stone', owned: false, ownedElsewhere: true } },
      ],
    })
    const { ownedLookup, targetDeckId } = prepare.mock.calls[0][1]
    expect(targetDeckId).toBeNull()
    expect(await ownedLookup(['Watery Grave', 'Mind Stone'])).toEqual(new Map([
      ['watery grave', [{ ...binderCard, binderQty: 1 }]],
    ]))
    const folder = calls.find(c => c.table === 'folders').payload
    expect(folder.type).toBe('builder_deck')
    expect(JSON.parse(folder.description)).not.toHaveProperty('linked_deck_id')
    expect(calls.every(c => c.op === 'insert' && ['folders', 'deck_cards', 'deck_categories'].includes(c.table))).toBe(true)
  })

  it('writes nothing when an incoming card has no printing', async () => {
    prepare.mockResolvedValue({ prepared: [], skippedNames: ['Watery Grave'] })
    await expect(saveTunedDeckCopy({ userId: 'viewer', sourceRows, swaps, sourceName: 'X' }))
      .rejects.toThrow(/Watery Grave/)
    expect(calls).toEqual([])
  })

  it('removes the half-written copy when the card insert fails', async () => {
    prepare.mockResolvedValue({ prepared: [resolved('Watery Grave', 'Land')], skippedNames: [] })
    failInsert.add('deck_cards')
    await expect(saveTunedDeckCopy({ userId: 'viewer', sourceRows, swaps, sourceName: 'X' }))
      .rejects.toThrow(/original deck is unchanged/)
    expect(calls.filter(c => c.op === 'delete').map(c => c.table)).toEqual(['deck_cards', 'deck_categories', 'folders'])
  })
})
