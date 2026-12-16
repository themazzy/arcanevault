// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TuneDeckPanel from './TuneDeckPanel'

afterEach(cleanup)

const NO = { gc: false, pfm: false, mld: false, extraTurn: false, multiTurn: false }
const PFM = { ...NO, gc: true, pfm: true }

function inputs() {
  return {
    rows: [
      { id: 'tomb', name: 'Ancient Tomb', qty: 1, role: 'Lands', isLand: true, isCommander: false, strength: 60, hasData: true, facts: PFM },
      { id: 'cmd', name: 'Some Commander', qty: 1, role: 'Synergy', isLand: false, isCommander: true, strength: null, hasData: false, facts: NO },
    ],
    pools: {
      Lands: [
        { name: 'Watery Grave', role: 'Lands', strength: 50, hasData: true, facts: NO, isLand: true, owned: true },
        { name: 'Drowned Catacomb', role: 'Lands', strength: 45, hasData: true, facts: NO, isLand: true, owned: false },
      ],
    },
    pairs: [],
    comboCompleters: new Set(),
    roleTargets: new Map(),
    deckColors: ['U', 'B'],
    fillerBasic: 'Island',
  }
}

function setup(overrides = {}) {
  const props = {
    estimate: 4,
    declared: 3,
    combosChecked: true,
    inputs: inputs(),
    source: 'owned',
    onSourceChange: vi.fn(),
    onCheckCombos: vi.fn(),
    estimateFor: vi.fn(() => ({ bracket: 3, combosChecked: false })),
    priceLabelFor: vi.fn(() => '€1.00'),
    costOf: vi.fn(() => 0),
    formatCost: v => `€${v}`,
    verifyCombos: vi.fn(async () => ({ pairs: [] })),
    onSave: vi.fn(async () => {}),
    onClose: vi.fn(),
    ...overrides,
  }
  render(<TuneDeckPanel {...props} />)
  return props
}

describe('TuneDeckPanel', () => {
  it('opens on "move down" to the declared bracket when the estimate is higher', () => {
    setup()
    const dialog = screen.getByRole('dialog', { name: 'Tune deck' })
    expect(within(dialog).getByRole('button', { name: /Move down/ }).getAttribute('aria-pressed')).toBe('true')
    expect(within(dialog).getByText('Ancient Tomb')).toBeTruthy()
    expect(within(dialog).getByText('Watery Grave')).toBeTruthy()
  })

  it('Try another moves to the next candidate, Keep this card blocks the move', async () => {
    const user = userEvent.setup()
    setup()
    await user.click(screen.getByRole('button', { name: 'Try another' }))
    expect(screen.getByText('Drowned Catacomb')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Keep this card' }))
    expect(screen.getByText(/Kept cards still break Bracket 3/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save as private copy' }).disabled).toBe(true)
  })

  it('checks combos before saving to a bracket that forbids them, and refuses a new pair', async () => {
    const user = userEvent.setup()
    const props = setup({ verifyCombos: vi.fn(async () => ({ pairs: [['Watery Grave', 'Some Card']] })) })
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(props.verifyCombos).toHaveBeenCalledTimes(1)
    expect(props.onSave).not.toHaveBeenCalled()
    expect(screen.getByText(/builds a two-card combo/)).toBeTruthy()
  })

  it('a move down refuses a combo the deck already had, and points to the combo check', async () => {
    const user = userEvent.setup()
    const props = setup({ combosChecked: false, verifyCombos: vi.fn(async () => ({ pairs: [['Isochron Scepter', 'Dramatic Reversal']] })) })
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(props.onSave).not.toHaveBeenCalled()
    expect(screen.getByText(/would still have Isochron Scepter \+ Dramatic Reversal\. Press Check combos/)).toBeTruthy()
  })

  it('staying in a bracket only refuses pairs the swaps bring in', async () => {
    const user = userEvent.setup()
    const base = inputs()
    const tuned = {
      ...base,
      rows: [...base.rows, { id: 'wd', name: 'Weak Draw', qty: 1, role: 'Draw', isLand: false, isCommander: false, strength: 20, hasData: true, facts: NO }],
      pools: { ...base.pools, Draw: [{ name: 'Great Draw', role: 'Draw', strength: 80, hasData: true, facts: NO, isLand: false, owned: true }] },
    }
    const props = setup({ estimate: 3, declared: 3, inputs: tuned, verifyCombos: vi.fn(async () => ({ pairs: [['Isochron Scepter', 'Dramatic Reversal']] })) })
    expect(screen.getByRole('button', { name: /Stronger/ }).getAttribute('aria-pressed')).toBe('true')
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(props.verifyCombos).toHaveBeenCalledTimes(1)
    expect(props.onSave).toHaveBeenCalledTimes(1)
  })

  it('saves once the check passes, and fails closed when the check is unavailable', async () => {
    const user = userEvent.setup()
    const props = setup()
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ goal: 'down', target: 3 }))
    cleanup()

    const failing = setup({ verifyCombos: vi.fn(async () => null) })
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(failing.onSave).not.toHaveBeenCalled()
    expect(screen.getByText(/Couldn’t check combos/)).toBeTruthy()
  })

  it('on someone else\u2019s deck says their list is never changed', () => {
    setup({ embedded: true, ownerLabel: 'Alex' })
    expect(screen.getByText(/Alex’s deck is never changed; saving makes a private copy in your decks/)).toBeTruthy()
  })

  it('offers Apply to this deck only with onApply, checks combos first, and never on someone else\u2019s deck', async () => {
    const user = userEvent.setup()
    setup()
    expect(screen.queryByRole('button', { name: 'Apply to this deck' })).toBeNull()
    cleanup()

    const props = setup({ onApply: vi.fn(async () => {}) })
    expect(screen.getByText(/You can undo it until the deck is next edited/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Apply to this deck' }))
    expect(props.verifyCombos).toHaveBeenCalledTimes(1)
    expect(props.onApply).toHaveBeenCalledWith(expect.objectContaining({ goal: 'down', target: 3 }))
    expect(props.onSave).not.toHaveBeenCalled()
    cleanup()

    const refused = setup({ onApply: vi.fn(async () => { throw new Error('The deck changed since this proposal. Nothing was applied.') }) })
    await user.click(screen.getByRole('button', { name: 'Apply to this deck' }))
    expect(refused.onApply).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/deck changed since this proposal/)).toBeTruthy()
    cleanup()

    setup({ onApply: vi.fn(), embedded: true, ownerLabel: 'Alex' })
    expect(screen.queryByRole('button', { name: 'Apply to this deck' })).toBeNull()
  })

  it('a spending limit skips an unowned card that is over it, and shows the extra controls', async () => {
    const user = userEvent.setup()
    setup({ spendLimit: 5, candidatePrice: () => 12, extraControls: <span>Spend menu</span> })
    const dialog = screen.getByRole('dialog', { name: 'Tune deck' })
    expect(within(dialog).getByText('Spend menu')).toBeTruthy()
    // Watery Grave is owned (free); rejecting it leaves only an unowned land over the limit.
    await user.click(within(dialog).getByRole('button', { name: /Try another/ }))
    expect(within(dialog).queryByText('Drowned Catacomb')).toBeNull()
    expect(within(dialog).getByText('Island')).toBeTruthy()
  })

  it('explains why an incomplete deck cannot be tuned', () => {
    setup({ blockedReason: 'Tune works on a complete deck of 100 cards; this one has 97.', inputs: null })
    expect(screen.getByText(/complete deck of 100 cards/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save as private copy' }).disabled).toBe(true)
  })
})
