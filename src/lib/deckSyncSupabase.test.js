import { beforeEach, describe, expect, it, vi } from 'vitest'

const { rpc, from } = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }))

vi.mock('./supabase', () => ({
  sb: { rpc, from },
}))

import { renameFolder, setDeckBracketState, fetchDeckBracketStates } from './deckSync'

describe('setDeckBracketState', () => {
  beforeEach(() => {
    rpc.mockReset()
  })

  it('records an estimate under a rules version through the pair RPC', async () => {
    const data = { state: { estimate: 3 }, deck_meta: { bracket: 3, bracketManual: false, bracketRules: 'r' } }
    rpc.mockResolvedValue({ data, error: null })

    await expect(setDeckBracketState('builder-1', 'estimate', 3, 'r')).resolves.toBe(data)
    expect(rpc).toHaveBeenCalledWith('set_deck_bracket_state', {
      p_deck_id: 'builder-1',
      p_op: 'estimate',
      p_value: 3,
      p_rules_version: 'r',
    })
  })

  it('sends nulls for Auto and for clearing', async () => {
    rpc.mockResolvedValue({ data: {}, error: null })

    await setDeckBracketState('builder-1', 'auto', null, 'r')
    await setDeckBracketState('builder-1', 'clear')

    expect(rpc).toHaveBeenNthCalledWith(1, 'set_deck_bracket_state', {
      p_deck_id: 'builder-1', p_op: 'auto', p_value: null, p_rules_version: 'r',
    })
    expect(rpc).toHaveBeenNthCalledWith(2, 'set_deck_bracket_state', {
      p_deck_id: 'builder-1', p_op: 'clear', p_value: null, p_rules_version: null,
    })
  })

  it('surfaces Supabase errors', async () => {
    const error = new Error('bracket update failed')
    rpc.mockResolvedValue({ data: null, error })

    await expect(setDeckBracketState('builder-1', 'declare', 4, 'r')).rejects.toBe(error)
  })
})

describe('fetchDeckBracketStates', () => {
  beforeEach(() => {
    from.mockReset()
  })

  it('reads the rows for the given decks, deduplicated, in one flat query', async () => {
    const rows = [{ folder_id: 'a', estimate: 3 }]
    const inFn = vi.fn().mockResolvedValue({ data: rows, error: null })
    const select = vi.fn(() => ({ in: inFn }))
    from.mockReturnValue({ select })

    await expect(fetchDeckBracketStates(['a', null, 'a', 'b'])).resolves.toBe(rows)
    expect(from).toHaveBeenCalledWith('deck_bracket_state')
    expect(select.mock.calls[0][0]).toContain('legacy_bracket')
    expect(inFn).toHaveBeenCalledWith('folder_id', ['a', 'b'])
  })

  it('skips the request when there is no deck id', async () => {
    await expect(fetchDeckBracketStates([null])).resolves.toEqual([])
    expect(from).not.toHaveBeenCalled()
  })
})

describe('renameFolder', () => {
  beforeEach(() => {
    rpc.mockReset()
  })

  it('renames through the RPC so a linked pair moves together', async () => {
    // A direct folders.update() renames one row of the pair, which left the
    // /builder index (it renders the collection side) on the old name.
    const data = { folder_id: 'builder-1', name: 'New Name', counterpart_id: 'collection-1' }
    rpc.mockResolvedValue({ data, error: null })

    await expect(renameFolder('builder-1', 'New Name')).resolves.toBe(data)
    expect(rpc).toHaveBeenCalledWith('rename_folder', {
      p_folder_id: 'builder-1',
      p_name: 'New Name',
    })
  })

  it('passes the raw name through — trimming and the length cap are the server\'s', async () => {
    rpc.mockResolvedValue({ data: {}, error: null })

    await renameFolder('binder-1', '  Spaced  ')

    expect(rpc).toHaveBeenCalledWith('rename_folder', {
      p_folder_id: 'binder-1',
      p_name: '  Spaced  ',
    })
  })

  it('surfaces Supabase errors', async () => {
    const error = new Error('Name cannot be empty')
    rpc.mockResolvedValue({ data: null, error })

    await expect(renameFolder('deck-1', '   ')).rejects.toBe(error)
  })
})
