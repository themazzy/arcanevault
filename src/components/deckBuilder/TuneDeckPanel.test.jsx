// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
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
  const { rerender } = render(<TuneDeckPanel {...props} />)
  return { ...props, refresh: patch => rerender(<TuneDeckPanel {...props} {...patch} />) }
}

function upgrades(count = 7) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: 'draw-' + i, name: 'Old ' + i, qty: 1, role: 'Draw', strength: 10 + i, facts: NO,
  }))
  const Draw = rows.map((r, i) => ({ ...r, name: 'New ' + i, strength: 90 - i, owned: false }))
  return { ...inputs(), rows, pools: { Draw } }
}

describe('TuneDeckPanel', () => {
  it('uses the declared destination if a delayed combo result raises the estimate', () => {
    const props = setup({ declared: 2, estimate: 2, combosChecked: false, combosLoading: true })
    props.refresh({ estimate: 4, combosChecked: true, combosLoading: false })
    expect(screen.getByRole('button', { name: 'Lower bracket' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: /2 · Battlecruiser/ })).toBeTruthy()
  })

  it('keeps the bracket picker available with filters collapsed and preserves the chosen destination', async () => {
    const user = userEvent.setup()
    const props = setup({ inputs: upgrades(), estimate: 2, declared: null, estimateFor: () => ({ bracket: 2 }) })
    await user.click(screen.getByRole('button', { name: 'Raise bracket' }))
    expect(screen.getByRole('button', { name: /Tune options/ }).getAttribute('aria-expanded')).toBe('false')
    await user.click(screen.getByRole('button', { name: /3 · Clash/ }))
    await user.click(screen.getByRole('button', { name: /5 · Unlimited/ }))
    await user.click(screen.getByRole('button', { name: 'Raise bracket' }))
    expect(screen.getByText(/estimate is B2, below B5/i)).toBeTruthy()
    expect(screen.getByText(/Not enough Game Changers in your pool to reach Bracket 5/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ goal: 'up', target: 5 }))
  })

  it('rechecks a power-down at B4 and refuses a new pair even though B4 permits combos', async () => {
    const user = userEvent.setup()
    const props = setup({ declared: 4, verifyCombos: vi.fn(async () => ({ pairs: [['Watery Grave', 'Other']] })) })
    await user.click(screen.getByRole('button', { name: 'Power down' }))
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(props.onSave).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/two-card combo/)
  })

  it('cannot save while the original deck combo check may change the proposal', () => {
    setup({ combosChecked: false, combosLoading: true })
    expect(screen.getByRole('button', { name: 'Save as private copy' }).disabled).toBe(true)
  })

  it('resets the review when a newly discovered longer combo protects a suggested cut', async () => {
    const user = userEvent.setup()
    const props = setup({ inputs: upgrades(), estimate: 3, combosChecked: false })
    await user.click(screen.getAllByRole('button', { name: 'Keep this card' })[1])
    props.refresh({ inputs: { ...upgrades(), comboPieceNames: new Set(['old 0']) }, combosChecked: true })
    expect(screen.queryByText('Old 0')).toBeNull()
  })

  it('opens on "move down" to the declared bracket when the estimate is higher', () => {
    setup()
    const dialog = screen.getByRole('dialog', { name: 'Tune deck' })
    expect(within(dialog).getByRole('button', { name: /Lower bracket/ }).getAttribute('aria-pressed')).toBe('true')
    expect(within(dialog).getByText('Ancient Tomb')).toBeTruthy()
    expect(within(dialog).getByText('Watery Grave')).toBeTruthy()
  })

  it('leaves required cuts visible and blocks saving until the keep is undone', async () => {
    const user = userEvent.setup()
    const props = setup({ source: 'recommended' })
    await user.click(screen.getByRole('button', { name: 'Try another' }))
    expect(screen.getByText('Drowned Catacomb')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Keep this card' }))
    expect(screen.getByRole('alert').textContent).toMatch(/Bracket 3 still needs a cut.*Ancient Tomb/)
    expect(screen.getByText('Drowned Catacomb')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save as private copy' }).disabled).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Undo keep' }))
    expect(screen.queryByRole('alert')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(props.onSave.mock.calls[0][0].swaps[0].in.name).toBe('Drowned Catacomb')
  })

  it('keeps the original five pairs in place and appends new ones only on Show more', async () => {
    const user = userEvent.setup()
    const props = setup({
      inputs: upgrades(), estimate: 3, source: 'recommended',
      costOf: swaps => swaps.length * 2, estimateFor: swaps => ({ bracket: swaps.length > 4 ? 3 : 2 }),
    })
    expect(screen.queryByText('Max swaps')).toBeNull()
    expect(screen.getByText('5 of 5 selected')).toBeTruthy()
    expect(screen.queryByText('Old 5')).toBeNull()
    await user.click(screen.getAllByRole('button', { name: 'Keep this card' })[1])
    expect(screen.getByText('4 of 5 selected')).toBeTruthy()
    expect(screen.getByText('€8 to buy')).toBeTruthy()
    expect(screen.getByText('Est. B3 → B2')).toBeTruthy()
    expect(screen.getAllByRole('listitem')[1].getAttribute('data-kept')).toBe('true')
    expect(screen.queryByText('Old 5')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Show more' }))
    expect(screen.getByText('6 of 7 selected')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
    expect(screen.getByText('€12 to buy')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    const copied = props.onSave.mock.calls[0][0].swaps
    expect(copied.map(s => s.in.name)).toEqual(['New 0', 'New 2', 'New 3', 'New 4', 'New 5', 'New 6'])
    expect(props.verifyCombos).toHaveBeenCalledWith(copied)
  })

  it('changes only the requested add, leaves an exhausted pair intact, and copies just the selected swaps', async () => {
    const user = userEvent.setup()
    const props = setup({ inputs: upgrades(6), estimate: 3, ownerLabel: 'Alex' })
    const tryFirst = screen.getAllByRole('button', { name: 'Try another' })[0]
    await user.click(tryFirst)
    expect(screen.getAllByRole('listitem').map(li => li.getAttribute('aria-label'))).toEqual([
      'Swap Old 0 for New 5', 'Swap Old 1 for New 1', 'Swap Old 2 for New 2', 'Swap Old 3 for New 3', 'Swap Old 4 for New 4',
    ])
    await user.click(tryFirst)
    expect(screen.getByText(/No other replacement/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
    await user.click(screen.getAllByRole('button', { name: 'Keep this card' })[1])
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    const copied = props.onSave.mock.calls[0][0].swaps
    expect(copied.map(s => s.in.name)).toEqual(['New 5', 'New 2', 'New 3', 'New 4'])
    expect(props.verifyCombos).toHaveBeenCalledWith(copied)
  })

  it('allows keeping every card without replacing a single pair or saving an empty tune', async () => {
    const user = userEvent.setup()
    setup({ inputs: upgrades(), estimate: 3 })
    for (const button of screen.getAllByRole('button', { name: 'Keep this card' })) await user.click(button)
    expect(screen.getByText('0 of 5 selected')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save as private copy' }).disabled).toBe(true)
    expect(screen.getAllByRole('button', { name: 'Undo keep' })).toHaveLength(5)
    await user.click(screen.getByRole('button', { name: 'Reset picks' }))
    expect(screen.getByText('5 of 5 selected')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save as private copy' }).disabled).toBe(false)
  })

  it('keeps decisions through price and combo refreshes and opens a fresh review for a new goal', async () => {
    const user = userEvent.setup()
    const props = setup({ inputs: upgrades(), estimate: 3, combosChecked: false })
    await user.click(screen.getAllByRole('button', { name: 'Keep this card' })[0])
    const refreshed = upgrades()
    refreshed.pools.Draw.reverse()
    props.refresh({ inputs: refreshed, combosChecked: true, costOf: swaps => swaps.length * 3 })
    expect(screen.getByText('4 of 5 selected')).toBeTruthy()
    expect(screen.getByText('€12 to buy')).toBeTruthy()
    expect(screen.getByText('New 0')).toBeTruthy()
    expect(screen.queryByText('New 6')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Raise bracket' }))
    expect(screen.getByText('5 of 5 selected')).toBeTruthy()
    expect(screen.getByText('New 6')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo keep' })).toBeNull()
  })

  it('shows all seven required swaps and blocks an incomplete move even when six remain selected', async () => {
    const data = upgrades()
    data.rows.forEach(row => { row.facts = { ...NO, gc: true } })
    const props = setup({ inputs: data, declared: 2, estimate: 5, estimateFor: () => ({ bracket: 2 }) })
    expect(screen.getByText('7 of 7 selected')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Keep this card' })[1])
    expect(screen.getByText('6 of 7 selected')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('Old 1')
    expect(screen.getByRole('button', { name: 'Save as private copy' }).disabled).toBe(true)
    expect(props.verifyCombos).not.toHaveBeenCalled()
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
    expect(screen.getByText(/still has Isochron Scepter \+ Dramatic Reversal\. Check combos/)).toBeTruthy()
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
    expect(screen.getByRole('button', { name: /Upgrade/ }).getAttribute('aria-pressed')).toBe('true')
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
    setup({ ownerLabel: 'Alex' })
    expect(screen.getByText(/Alex’s deck won’t change/)).toBeTruthy()
  })

  it('shows the deck front face and owned print, and enlarges the selected card', async () => {
    const data = inputs()
    data.rows[0].sfCard = { card_faces: [{ image_uris: { normal: '/tomb.jpg' } }] }
    data.pools.Lands[0].cand = { card: { scryfall_id: 'abcdef00-0000-0000-0000-000000000000' } }
    const props = setup({ inputs: data, requestPrintings: vi.fn(), printingFor: () => ({ image: '/other.jpg' }) })
    expect(screen.getByAltText('Ancient Tomb').getAttribute('src')).toBe('/tomb.jpg')
    expect(screen.getByAltText('Watery Grave').src).toContain('/small/front/a/b/abcdef00-')
    expect(props.requestPrintings).not.toHaveBeenCalled()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Enlarge Ancient Tomb' }))
    const preview = screen.getByRole('dialog', { name: 'Ancient Tomb' })
    expect(within(preview).getByAltText('Ancient Tomb')).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Ancient Tomb' })).toBeNull()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('resolves unowned cards by name and keeps their name and price if art fails', async () => {
    const data = inputs()
    data.rows[0].card = { image_uri: '/deck.jpg' }
    data.pools.Lands[0].cand = { image: '/owned.jpg' }
    const props = setup({ inputs: data, requestPrintings: vi.fn(), printingFor: name =>
      name === 'Drowned Catacomb' ? { image: '/display.jpg' } : undefined })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try another' }))
    expect(props.requestPrintings).toHaveBeenCalledWith(['Drowned Catacomb'])
    const art = screen.getByAltText('Drowned Catacomb')
    expect(art.getAttribute('src')).toBe('/display.jpg')
    fireEvent.error(art)
    expect(screen.getByText('Drowned Catacomb')).toBeTruthy()
    expect(screen.queryByAltText('Drowned Catacomb')).toBeNull()
    expect(screen.getByText('€1.00 to buy')).toBeTruthy()
  })

  it('shows mana symbols and the swap explanation for nonlands', async () => {
    const data = inputs()
    data.rows = [{ ...data.rows[0], name: 'Mind Stone', isLand: false, role: 'Ramp', facts: NO, card: { mana_cost: '{2}', cmc: 2 } }]
    data.pools = { Ramp: [{ name: 'Sol Ring', strength: 90, hasData: true, owned: true, facts: NO, role: 'Ramp', cand: { mana_cost: '{1}', cmc: 1 } }] }
    setup({ inputs: data, estimate: 3 })
    expect(screen.getByAltText('{2}')).toBeTruthy()
    expect(screen.getByAltText('{1}')).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Why?' }))
    expect(screen.getByText('Upgrade ramp')).toBeTruthy()
    expect(screen.getByText(/Mana value 2 → 1/)).toBeTruthy()
  })

  it.each([null, 'Alex'])('only offers a private copy for owner label %s', ownerLabel => {
    setup({ ownerLabel })
    expect(screen.queryByRole('button', { name: /^Apply/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save as private copy' })).toBeTruthy()
    expect(screen.getByText(/No owned cards move/)).toBeTruthy()
  })

  it('keeps the review open when saving a copy fails', async () => {
    const props = setup({ onSave: vi.fn().mockRejectedValue(new Error('The original deck is unchanged.')) })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(screen.getByText(/original deck is unchanged/)).toBeTruthy()
    expect(props.onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save as private copy' }).disabled).toBe(false)
  })

  it('shows where a recommendation is owned and prices another copy', async () => {
    const data = inputs()
    data.pools.Lands[1].ownedElsewhere = true
    setup({
      inputs: data, source: 'recommended', spendLimit: 5, candidatePrice: () => 3,
      priceLabelFor: () => '€3', costOf: swaps => swaps.filter(s => !s.in.owned).length * 3,
    })
    expect(screen.getByText('In your binders')).toBeTruthy()
    expect(screen.getByText('€0 of €5 budget')).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try another' }))
    expect(screen.getByText(/Owned elsewhere/).textContent).toContain('€3 for another copy')
    expect(screen.getByText('€3 of €5 budget')).toBeTruthy()
  })

  it('a spending limit skips an unowned card that is over it, and shows the extra controls', async () => {
    const user = userEvent.setup()
    setup({ source: 'recommended', spendLimit: 5, candidatePrice: () => 12, extraControls: <span>Spend menu</span> })
    const dialog = screen.getByRole('dialog', { name: 'Tune deck' })
    expect(within(dialog).getByText('Spend menu')).toBeTruthy()
    expect(within(dialog).getByText('€0 of €5 budget')).toBeTruthy()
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
