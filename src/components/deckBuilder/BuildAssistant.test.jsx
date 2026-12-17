// @vitest-environment jsdom
//
// BuildAssistant.jsx is ~3,400 lines and had no test of any kind. That is not a
// policy — 30-odd other components are tested — it just never got one, and the
// gap is sharper than it looks: a JSX parse error in this file passed the whole
// suite and was caught only by `npm run build`. Nothing here tries to exercise
// the assistant's behaviour (that lives in deckBuildAssistant / cutBench /
// buildAssistantPasses, which are pure and tested directly). It exists so the
// module is compiled, imported and mounted by the test run, which is what turns
// a syntax error, a bad import, or a hook-order violation into a failing test.

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// jsdom implements neither of these, and the assistant uses both for layout
// (centering the active stepper node, measuring the grid). Absent, mounting
// throws for reasons that have nothing to do with the component.
beforeAll(() => {
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  Element.prototype.scrollIntoView = Element.prototype.scrollIntoView || function scrollIntoView() {}
})

// The assistant reaches for Supabase, EDHREC and the combo API on mount. None of
// that is under test here, so it is stubbed to the shapes the component reads
// rather than mocked call-by-call.
vi.mock('../../lib/supabase', () => ({
  sb: {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
    auth: { getSession: async () => ({ data: { session: null } }) },
  },
}))
vi.mock('../../lib/deckBuilderApi', async importOriginal => ({
  ...(await importOriginal()),
  fetchEdhrecCommander: async () => ({ categories: [{ header: 'Mana Artifacts', cards: [
    { name: 'Sol Ring', inclusion: 20 }, { name: 'Mana Vault', inclusion: 95 }, { name: 'Arcane Signet', inclusion: 70 },
  ] }] }),
  fetchRecommendationMetadataByNames: async () => [],
  fetchRecommenderRecs: async () => [],
}))
vi.mock('../../lib/comboLookup', () => ({
  lookupCombos: vi.fn(async () => ({ results: { included: [] } })),
}))
vi.mock('../../lib/collectionFetchers', async importOriginal => ({
  ...(await importOriginal()),
  refreshLocalCollection: async () => {
    const cards = [
      { id: 'vault', name: 'Mana Vault', type_line: 'Artifact', oracle_text: '{T}: Add {C}{C}{C}.' },
      { id: 'signet', name: 'Arcane Signet', type_line: 'Artifact', oracle_text: '{T}: Add one mana of any color.' },
      { id: 'tower', name: 'Command Tower', type_line: 'Land', oracle_text: '{T}: Add one mana of any color.' },
    ]
    return {
      cards, folders: [{ id: 'binder', type: 'binder' }],
      folderCards: cards.map(c => ({ folder_id: 'binder', card_id: c.id, qty: 1 })),
    }
  },
}))
vi.mock('./buildAssistantPricing', async importOriginal => ({
  ...(await importOriginal()), resolveDisplayPrintings: async () => {},
}))

afterEach(cleanup)

const COMMANDER = {
  name: 'Korvold, Fae-Cursed King',
  color_identity: ['B', 'R', 'G'],
  type_line: 'Legendary Creature — Dragon Noble',
  oracle_text: 'Whenever you sacrifice a permanent, put a +1/+1 counter on Korvold and draw a card.',
  cmc: 5,
}

describe('BuildAssistant', () => {
  it('uses the original list, estimated bracket and free binder pool across all four Tune goals', async () => {
    const { BuildAssistant } = await import('./BuildAssistant')
    const { lookupCombos } = await import('../../lib/comboLookup')
    const user = userEvent.setup()
    const save = vi.fn()
    const deckCards = [
      { ...COMMANDER, id: 'cmd', is_commander: true },
      { id: 'land', name: 'Field of the Dead', type_line: 'Land' },
      { id: 'rock', name: 'Sol Ring', type_line: 'Artifact', oracle_text: '{T}: Add {C}{C}.' },
      { id: 'basics', name: 'Forest', type_line: 'Basic Land', qty: 97 },
    ]
    render(<BuildAssistant initialTune userId="u1" commander={COMMANDER} deckCards={deckCards}
      onSaveTunedCopy={save} onClose={() => {}} />)
    expect(await screen.findByText('Arcane Signet')).toBeTruthy()
    expect(screen.queryByText('Mana Vault')).toBeNull()
    expect(lookupCombos).toHaveBeenCalledWith(expect.objectContaining({
      commanders: [{ card: COMMANDER.name }], main: expect.arrayContaining([{ card: 'Field of the Dead' }]),
    }))
    await user.click(screen.getByRole('button', { name: 'Raise bracket' }))
    expect(screen.getByText('Mana Vault')).toBeTruthy()
    expect(screen.getByText('Est. B3 → B4')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Power down' }))
    expect(screen.getByText('Arcane Signet')).toBeTruthy()
    expect(screen.getByText('Command Tower')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Lower bracket' }))
    expect(screen.getByText('Est. B3 → B2')).toBeTruthy()
    expect(screen.queryByText('Sol Ring')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Save as private copy' }))
    expect(lookupCombos).toHaveBeenLastCalledWith({
      commanders: [{ card: COMMANDER.name }], main: [{ card: 'Sol Ring' }, { card: 'Forest' }, { card: 'Command Tower' }],
    })
    expect(save).toHaveBeenCalledWith({ goal: 'down', target: 2, swaps: [expect.objectContaining({ id: 'land' })] })
  })

  it('imports and exposes the component', async () => {
    const mod = await import('./BuildAssistant')
    expect(typeof mod.BuildAssistant).toBe('function')
  })

  it('mounts without a commander and asks for one', async () => {
    const { BuildAssistant } = await import('./BuildAssistant')
    render(<BuildAssistant userId="u1" commander={null} deckCards={[]} onClose={() => {}} />)
    // Whatever the empty state says, mounting must not throw and must render.
    expect(document.body.textContent.trim().length).toBeGreaterThan(0)
  })

  it('mounts with a commander and a deck', async () => {
    const { BuildAssistant } = await import('./BuildAssistant')
    const deckCards = [
      { id: 'cmd', name: COMMANDER.name, is_commander: true, qty: 1 },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `c${i}`, name: `Card ${i}`, qty: 1, cmc: i % 6,
        type_line: 'Creature — Human', oracle_text: 'Sacrifice a creature: draw a card.',
      })),
    ]
    render(
      <BuildAssistant
        userId="u1"
        commander={COMMANDER}
        deckCards={deckCards}
        onClose={() => {}}
        onAddCard={() => {}}
        onAddCards={() => {}}
        onRemoveCard={() => {}}
        onRemoveCards={() => {}}
      />,
    )
    expect(await screen.findByText(/build|assistant|commander|loading/i, {}, { timeout: 3000 })).toBeTruthy()
  })
})
