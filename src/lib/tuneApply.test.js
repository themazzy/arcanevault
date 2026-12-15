import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()
vi.mock('./supabase', () => ({ sb: { rpc: (...a) => rpc(...a) } }))
vi.mock('./deckBuilderWrites', async importOriginal => ({
  ...(await importOriginal()),
  requireCardPrintIds: async rows => rows.map(r => ({ ...r, card_print_id: `print-${r.name}` })),
}))
const prepare = vi.fn()
vi.mock('./deckAutomaticRows', () => ({ prepareAutomaticDeckRows: (...a) => prepare(...a) }))

const { applyTuneInPlace, deckUndoSignature, fetchTuneUndoStatus, tuneErrorMessage, undoLastTune } = await import('./tuneApply')

const resolved = (name, type_line, oracle_text = '') => ({
  sfCard: { name, type_line, oracle_text },
  row: { id: `tmp-${name}`, name, type_line, qty: 1, foil: false, board: 'main', is_commander: false },
})

const deck = [
  { id: 'r-cmd', name: 'Some Commander', qty: 1, is_commander: true, board: 'main', card_print_id: 'p-cmd' },
  { id: 'r-tomb', name: 'Ancient Tomb', qty: 1, board: 'main', card_print_id: 'p-tomb' },
  { id: 'r-island', name: 'Island', qty: 10, board: 'main', card_print_id: 'p-island', foil: false },
  { id: 'r-sol', name: 'Sol Ring', qty: 1, board: 'main', card_print_id: 'p-sol' },
]
const swap = (id, inName) => ({ id, out: { id }, in: { name: inName } })

beforeEach(() => {
  rpc.mockReset()
  prepare.mockReset()
})

describe('applyTuneInPlace', () => {
  it('sends cuts with the quantity each row must still hold, a basic as a top-up of its row, and new cards with a category', async () => {
    prepare.mockResolvedValue({ prepared: [resolved('Arcane Signet', 'Artifact', '{T}: Add one mana of any color in your commander’s color identity.')], skippedNames: [] })
    rpc.mockResolvedValue({ data: { op_id: 'op', replayed: false, inserted: ['new'] }, error: null })
    const res = await applyTuneInPlace({
      deckId: 'd1', userId: 'u1', priceSource: 'cardmarket_trend', sourceRows: deck,
      swaps: [swap('r-tomb', 'Island'), swap('r-sol', 'Arcane Signet')], goal: 'down', target: 3, opId: 'op',
    })
    expect(prepare).toHaveBeenCalledWith([expect.objectContaining({ name: 'Arcane Signet' })], expect.objectContaining({ targetDeckId: 'd1' }))
    const [fn, args] = rpc.mock.calls[0]
    expect(fn).toBe('apply_deck_tune')
    expect(args.p_deck).toBe('d1')
    expect(args.p_op_id).toBe('op')
    expect(args.p_cuts).toEqual([{ id: 'r-tomb', qty: 1, expected_qty: 1 }, { id: 'r-sol', qty: 1, expected_qty: 1 }])
    expect(args.p_adds).toEqual([
      { card_print_id: 'p-island', foil: false, qty: 1, category: null },
      { card_print_id: 'print-Arcane Signet', foil: false, qty: 1, category: 'Ramp' },
    ])
    expect(args.p_summary).toBe('Move down to Bracket 3: 2 swaps')
    expect(res.summary).toBe('Move down to Bracket 3: 2 swaps')
  })

  it('refuses before writing when a swapped row is gone or a printing cannot be found', async () => {
    await expect(applyTuneInPlace({ deckId: 'd1', sourceRows: deck, swaps: [swap('gone', 'Island')], goal: 'stronger' }))
      .rejects.toThrow(/deck changed since this proposal/)
    prepare.mockResolvedValue({ prepared: [], skippedNames: ['Nonexistent Card'] })
    await expect(applyTuneInPlace({ deckId: 'd1', sourceRows: deck, swaps: [swap('r-sol', 'Nonexistent Card')], goal: 'stronger' }))
      .rejects.toThrow(/Couldn’t find a printing for Nonexistent Card\. Nothing was applied/)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('turns a server refusal into its readable hint', async () => {
    prepare.mockResolvedValue({ prepared: [], skippedNames: [] })
    rpc.mockResolvedValue({ data: null, error: { message: 'deck_changed', code: 'P0001', hint: 'The deck changed since this proposal. Nothing was applied.' } })
    await expect(applyTuneInPlace({ deckId: 'd1', sourceRows: deck, swaps: [swap('r-tomb', 'Island')], goal: 'stronger' }))
      .rejects.toThrow('The deck changed since this proposal. Nothing was applied.')
    rpc.mockResolvedValue({ data: null, error: { message: 'fetch failed' } })
    await expect(applyTuneInPlace({ deckId: 'd1', sourceRows: deck, swaps: [swap('r-tomb', 'Island')], goal: 'stronger' }))
      .rejects.toThrow('Applying the tune failed. Your deck is unchanged.')
  })
})

describe('undo and status', () => {
  it('undo returns the summary, or the server’s reason it can’t', async () => {
    rpc.mockResolvedValue({ data: { summary: 'Stronger here: 3 swaps' }, error: null })
    expect(await undoLastTune('d1')).toEqual({ summary: 'Stronger here: 3 swaps' })
    expect(rpc).toHaveBeenCalledWith('undo_deck_tune', { p_deck: 'd1' })
    rpc.mockResolvedValue({ data: null, error: { message: 'deck_changed', hint: 'The deck was edited after the tune, so it can no longer be undone.' } })
    await expect(undoLastTune('d1')).rejects.toThrow('The deck was edited after the tune, so it can no longer be undone.')
  })

  it('status is null when the read fails (e.g. before the migration runs)', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'Could not find the function' } })
    expect(await fetchTuneUndoStatus('d1')).toBeNull()
  })

  it('maps unknown errors to the fallback', () => {
    expect(tuneErrorMessage({ message: 'nothing_to_undo' }, 'x')).toBe('There is no tune to undo on this deck.')
    expect(tuneErrorMessage({ message: 'boom' }, 'fallback')).toBe('fallback')
  })
})

describe('deckUndoSignature', () => {
  it('changes with any field the server digest covers, and ignores row order and display fields', () => {
    const base = deckUndoSignature(deck)
    expect(deckUndoSignature([...deck].reverse())).toBe(base)
    expect(deckUndoSignature(deck.map(r => ({ ...r, image_uri: 'x' })))).toBe(base)
    expect(deckUndoSignature(deck.map(r => (r.id === 'r-island' ? { ...r, qty: 9 } : r)))).not.toBe(base)
    expect(deckUndoSignature(deck.map(r => (r.id === 'r-sol' ? { ...r, category_id: 'c1' } : r)))).not.toBe(base)
    expect(deckUndoSignature(deck.slice(1))).not.toBe(base)
  })
})
