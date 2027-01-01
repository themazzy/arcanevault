// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CardDetail } from './CardComponents'
import CardPreview from './CardPreview'
import { CardBrowserContent } from './CardBrowserViews'

vi.mock('../lib/supabase', () => ({
  sb: { from: () => ({ update: () => ({ eq: async () => ({ error: null }) }) }) },
}))
vi.mock('../lib/db', () => ({ putCards: vi.fn().mockResolvedValue(undefined) }))

const CARD = {
  id: 'card-1',
  name: 'Regression Test Card',
  qty: 1,
  foil: false,
  condition: 'near_mint',
  language: 'en',
  set_code: 'tst',
  collector_number: '1',
}

const SF_CARD = {
  name: CARD.name,
  set_name: 'Test Set',
  type_line: 'Artifact Creature — Test',
  mana_cost: '{1}{W} // {2}{U}',
  oracle_text: 'A card used to verify conditional detail rendering.',
  prices: {},
}

function Detail({ card, ...rest }) {
  return (
    <MemoryRouter>
      <CardDetail card={card} sfCard={SF_CARD} readOnly onClose={vi.fn()} {...rest} />
    </MemoryRouter>
  )
}

describe('CardDetail', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
    vi.stubGlobal('ResizeObserver', class ResizeObserver {
      observe() {}
      disconnect() {}
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('safely transitions between no card and a rendered card', () => {
    const { container, rerender } = render(<Detail card={null} />)
    expect(container.innerHTML).toBe('')

    rerender(<Detail card={CARD} />)
    expect(screen.getAllByText('Artifact Creature — Test').length).toBeGreaterThan(0)
    expect(screen.getByText('A card used to verify conditional detail rendering.')).toBeTruthy()
    expect(screen.getByText('//')).toBeTruthy()

    rerender(<Detail card={null} />)
    expect(screen.queryByText('Artifact Creature — Test')).toBe(null)
  })

  it('points the sliding tab underline at the active tab', async () => {
    render(<Detail card={CARD} />)
    const bar = document.querySelector('[style*="--tab-count"]')
    // Read-only: Prices / Rulings / Legality, opening on Prices.
    expect(bar.style.getPropertyValue('--tab-count')).toBe('3')
    expect(bar.style.getPropertyValue('--tab-index')).toBe('0')

    await userEvent.click(screen.getByRole('button', { name: 'Legality' }))
    expect(bar.style.getPropertyValue('--tab-index')).toBe('2')
  })

  it('shows the set code as its own meta field, after the set name', () => {
    render(<Detail card={CARD} />)
    // Separators are CSS ::before, so the fields are plain adjacent spans.
    expect(screen.getByText('Test Set')).toBeTruthy()
    expect(screen.getByText('TST')).toBeTruthy()
    expect(screen.getByText('#1')).toBeTruthy()
  })

  it('links the set name to that set\'s full card list', () => {
    render(<Detail card={CARD} />)
    expect(screen.getByRole('link', { name: 'Test Set' }).getAttribute('href')).toBe('/sets/tst')
  })

  it('does not repeat the set code as the name when the set name is unknown', () => {
    // sfCard with no set_name — the first field falls back to the code, and the
    // dedicated code field is dropped rather than rendering "TST • TST".
    render(
      <MemoryRouter>
        <CardDetail card={CARD} sfCard={{ ...SF_CARD, set_name: undefined }} readOnly onClose={vi.fn()} />
      </MemoryRouter>
    )
    expect(screen.getAllByText('TST').length).toBe(1)
  })

  it('has no Card tab — its text lives beside the image, always visible', () => {
    render(<Detail card={CARD} />)
    // The former "Card" tab button is gone; read-only surfaces have no "Edit" tab.
    expect(screen.queryByRole('button', { name: 'Card' })).toBe(null)
    expect(screen.queryByRole('button', { name: 'Edit' })).toBe(null)
    // Oracle text is rendered regardless of which tab is active.
    expect(screen.getByText('A card used to verify conditional detail rendering.')).toBeTruthy()
  })

  it('defaults a read-only surface to the Prices tab', () => {
    render(<Detail card={CARD} />)
    expect(screen.getByText('Today across marketplaces')).toBeTruthy()
  })

  it('honors readOnlyDefaultTab (deck builder opens on Legality, not Prices)', () => {
    render(<Detail card={CARD} readOnlyDefaultTab="legality" />)
    expect(screen.queryByText('Today across marketplaces')).toBe(null)
  })

  it('defaults an editable surface to the Edit tab', () => {
    render(
      <MemoryRouter>
        <CardDetail card={CARD} sfCard={SF_CARD} onClose={vi.fn()} onSave={vi.fn()} />
      </MemoryRouter>
    )
    expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeTruthy()
  })

  it('keeps unsaved quantity edits when reading the Rules tab', async () => {
    render(<Detail card={CARD} readOnly={false} />)
    await userEvent.click(screen.getByRole('button', { name: 'Increase quantity' }))
    await userEvent.click(screen.getByRole('button', { name: 'Rules' }))
    expect(screen.getByText(SF_CARD.oracle_text)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText('Quantity').value).toBe('2')
  })

  it('turns the art, rules and stats together for a physical back face', async () => {
    const card_faces = [
      { name: 'Day', oracle_text: 'Daybound', power: '1', toughness: '2', image_uris: { large: '/day.jpg', art_crop: '/sun.jpg' } },
      { name: 'Night', oracle_text: 'Nightbound', power: '4', toughness: '5', image_uris: { large: '/night.jpg', art_crop: '/moon.jpg' } },
    ]
    render(<Detail card={CARD} sfCard={{ card_faces }} />)
    expect(screen.getByText('Daybound')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Oracle text' })).toBeTruthy()
    expect(document.querySelector('img[src="/sun.jpg"]')).toBeTruthy()
    expect(screen.queryByText('Nightbound')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Flip Face' }))
    expect(await screen.findByText('Nightbound')).toBeTruthy()
    expect(document.querySelector('img[src="/moon.jpg"]')).toBeTruthy()
    expect(document.querySelector('img[src="/sun.jpg"]')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Night' })).toBeTruthy()
    expect(screen.getByText('4/5')).toBeTruthy()
    expect(screen.queryByText('1/2')).toBeNull()
  })

  it('shows both halves of a single-image split card together', () => {
    const card_faces = [{ name: 'Part A', oracle_text: 'Draw a card.' }, { name: 'Part B', oracle_text: 'Discard a card.' }]
    render(<Detail card={CARD} sfCard={{ ...SF_CARD, card_faces }} />)
    expect(screen.getByText('Draw a card.')).toBeTruthy()
    expect(screen.getByText('Discard a card.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Flip Face' })).toBeNull()
  })

  it('keeps the active card when the zoomed image is dismissed', async () => {
    const onClose = vi.fn()
    const onNavigate = vi.fn()
    render(<Detail card={CARD} sfCard={{ ...SF_CARD, image_uris: { large: '/card.jpg' } }}
      onClose={onClose} onNavigate={onNavigate} navIndex={0} navTotal={2} />)
    await userEvent.click(screen.getByRole('button', { name: 'Enlarge ' + CARD.name }))
    expect(screen.getByRole('button', { name: 'Close preview' })).toBeTruthy()
    await userEvent.keyboard('{ArrowRight}{Escape}')
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  it('only loads full details on demand and returns to the standalone preview on Escape', async () => {
    const onClose = vi.fn()
    const id = 'aabbccdd-1111-2222-3333-aabbccddeeff'
    const image = `https://cards.scryfall.io/normal/front/a/a/${id}.jpg`
    render(<MemoryRouter><CardPreview card={{ name: 'Sol Ring', image }} onClose={onClose} /></MemoryRouter>)
    expect(fetch).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Card details' }))
    expect(fetch).toHaveBeenCalledWith(`https://api.scryfall.com/cards/${id}`)
    expect(screen.getByRole('button', { name: 'Legality' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Card details' })).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('browses text rows in visible order and keeps bulk selection separate', async () => {
    const cards = [{ ...CARD, id: 'b', name: 'Bolt' }, { ...CARD, id: 'a', name: 'Arc', _folder_qty: 2 }]
    const props = {
      cards, sfMap: {}, viewMode: 'text', groupBy: 'none',
      onVisibleOrder: vi.fn(), onSelect: vi.fn(), onToggleSelect: vi.fn(),
    }
    const { rerender } = render(<CardBrowserContent {...props} />)
    expect(props.onVisibleOrder).toHaveBeenCalledWith(['a', 'b'])
    expect(cards[0].id).toBe('b')
    screen.getByRole('button', { name: /Arc/ }).focus()
    await userEvent.keyboard('{Enter}')
    expect(props.onSelect).toHaveBeenCalledWith(cards[1])
    rerender(<CardBrowserContent {...props} selectMode />)
    await userEvent.click(screen.getByRole('button', { name: /Arc/ }))
    expect(props.onToggleSelect).toHaveBeenCalledWith('a', 2)
    expect(props.onSelect).toHaveBeenCalledOnce()
  })

  describe('prev/next stepper', () => {
    const navProps = { navIndex: 1, navTotal: 4, onNavigate: vi.fn() }

    it('shows the position and steps in both directions', async () => {
      const onNavigate = vi.fn()
      render(<Detail card={CARD} {...navProps} onNavigate={onNavigate} />)

      expect(screen.getByText('2 / 4')).toBeTruthy()

      await userEvent.click(screen.getByRole('button', { name: 'Next card' }))
      expect(onNavigate).toHaveBeenCalledWith(1)

      await userEvent.click(screen.getByRole('button', { name: 'Previous card' }))
      expect(onNavigate).toHaveBeenLastCalledWith(-1)
    })

    it('disables the button at each end of the list instead of wrapping', () => {
      const { rerender } = render(<Detail card={CARD} {...navProps} navIndex={0} />)
      expect(screen.getByRole('button', { name: 'Previous card (←)' }).disabled).toBe(true)
      expect(screen.getByRole('button', { name: 'Next card (→)' }).disabled).toBe(false)
      // The gutter aside for a card that isn't there drops out of the
      // accessibility tree entirely rather than announcing a dead control.
      expect(screen.queryByRole('button', { name: 'Previous card' })).toBe(null)

      rerender(<Detail card={CARD} {...navProps} navIndex={3} />)
      expect(screen.getByRole('button', { name: 'Previous card (←)' }).disabled).toBe(false)
      expect(screen.getByRole('button', { name: 'Next card (→)' }).disabled).toBe(true)
      expect(screen.queryByRole('button', { name: 'Next card' })).toBe(null)
    })

    it('hides the stepper without onNavigate, for a lone card, or off-list', () => {
      const { rerender } = render(<Detail card={CARD} navIndex={1} navTotal={4} />)
      expect(screen.queryByRole('button', { name: 'Next card' })).toBe(null)

      rerender(<Detail card={CARD} {...navProps} navIndex={0} navTotal={1} />)
      expect(screen.queryByRole('button', { name: 'Next card' })).toBe(null)

      rerender(<Detail card={CARD} {...navProps} navIndex={-1} />)
      expect(screen.queryByRole('button', { name: 'Next card' })).toBe(null)
    })

    it('renders the gutter asides with the neighbouring cards art', async () => {
      const onNavigate = vi.fn()
      render(
        <Detail
          card={CARD}
          navIndex={1}
          navTotal={4}
          onNavigate={onNavigate}
          navPrev={{ name: 'Before Card', image: 'https://img/before.jpg' }}
          navNext={{ name: 'After Card', image: 'https://img/after.jpg' }}
        />
      )

      const nextAside = screen.getByRole('button', { name: 'Next card: After Card' })
      expect(screen.getByRole('button', { name: 'Previous card: Before Card' })).toBeTruthy()
      expect(document.querySelector('img[src="https://img/after.jpg"]')).toBeTruthy()

      await userEvent.click(nextAside)
      expect(onNavigate).toHaveBeenCalledWith(1)
    })

    it('navigates from the thumbnail, not just the pill under it', async () => {
      // The thumbnail changes on hover, so it has to be part of the control —
      // a preview that reacts to the pointer but ignores clicks reads as broken.
      const onNavigate = vi.fn()
      render(
        <Detail
          card={CARD}
          navIndex={1}
          navTotal={4}
          onNavigate={onNavigate}
          navNext={{ name: 'After Card', image: 'https://img/after.jpg' }}
        />
      )

      await userEvent.click(document.querySelector('img[src="https://img/after.jpg"]'))
      expect(onNavigate).toHaveBeenCalledWith(1)
    })

    it('keeps the asides usable when a neighbour has no preview image', () => {
      render(<Detail card={CARD} {...navProps} />)
      // No navPrev/navNext supplied — no thumbnail, buttons still work.
      expect(screen.getByRole('button', { name: 'Previous card' }).disabled).toBe(false)
      expect(screen.getByRole('button', { name: 'Next card' }).disabled).toBe(false)
    })

    it('marks the direction of travel so the incoming card slides in from it', async () => {
      const { container } = render(<Detail card={CARD} {...navProps} />)
      const heroClass = () => container.querySelector('[class*="detailHero"]').className

      expect(heroClass()).not.toMatch(/detailHeroStep/)

      await userEvent.click(screen.getByRole('button', { name: 'Next card' }))
      expect(heroClass()).toMatch(/detailHeroStepNext/)

      await userEvent.click(screen.getByRole('button', { name: 'Previous card' }))
      expect(heroClass()).toMatch(/detailHeroStepPrev/)
    })

    it('steps with the arrow keys, but not while a field has focus', async () => {
      const onNavigate = vi.fn()
      render(
        <MemoryRouter>
          <CardDetail card={CARD} sfCard={SF_CARD} onClose={vi.fn()} onSave={vi.fn()}
            navIndex={1} navTotal={4} onNavigate={onNavigate} />
        </MemoryRouter>
      )

      await userEvent.keyboard('{ArrowRight}')
      expect(onNavigate).toHaveBeenCalledWith(1)
      await userEvent.keyboard('{ArrowLeft}')
      expect(onNavigate).toHaveBeenLastCalledWith(-1)

      // Editable surface: the arrow keys belong to the quantity field once it
      // has focus.
      onNavigate.mockClear()
      await userEvent.click(document.querySelector('[name="card-detail-quantity"]'))
      await userEvent.keyboard('{ArrowRight}')
      expect(onNavigate).not.toHaveBeenCalled()
    })

    it('re-derives the edit form when the card is swapped in place', async () => {
      const OTHER = { ...CARD, id: 'card-2', name: 'Second Card', qty: 7, condition: 'damaged' }
      const { rerender } = render(
        <MemoryRouter>
          <CardDetail card={CARD} sfCard={SF_CARD} onClose={vi.fn()} onSave={vi.fn()}
            navIndex={0} navTotal={2} onNavigate={vi.fn()} />
        </MemoryRouter>
      )
      expect(document.querySelector('[name="card-detail-quantity"]').value).toBe('1')

      // Stepping does not remount (the active tab survives), so the per-card
      // form state has to follow the new card.
      rerender(
        <MemoryRouter>
          <CardDetail card={OTHER} sfCard={SF_CARD} onClose={vi.fn()} onSave={vi.fn()}
            navIndex={1} navTotal={2} onNavigate={vi.fn()} />
        </MemoryRouter>
      )
      await waitFor(() => expect(document.querySelector('[name="card-detail-quantity"]').value).toBe('7'))
      expect(screen.getByRole('button', { name: 'Damaged' })).toBeTruthy()
    })
  })

  // Each editable test uses its own set/collector number: fetchFullCard and
  // fetchPrintingLanguages both memoize on that key at module scope.
  function Editable({ card, ...rest }) {
    return (
      <MemoryRouter>
        <CardDetail card={card} sfCard={SF_CARD} onClose={vi.fn()} onSave={vi.fn()} {...rest} />
      </MemoryRouter>
    )
  }

  function stubLanguageSearch(langs) {
    vi.stubGlobal('fetch', vi.fn(url => String(url).includes('/cards/search')
      ? Promise.resolve({ ok: true, json: async () => ({ data: langs.map(lang => ({ lang })) }) })
      : Promise.resolve({ ok: false })))
  }

  it('offers only the languages the printing was actually released in', async () => {
    stubLanguageSearch(['en', 'ja', 'de'])
    render(<Editable card={{ ...CARD, set_code: 'lng', collector_number: '5' }} />)

    await userEvent.click(screen.getByRole('button', { name: 'English' }))

    await waitFor(() => expect(screen.getByRole('button', { name: /Japanese/ })).toBeTruthy())
    expect(screen.getByRole('button', { name: /German/ })).toBeTruthy()
    // Present in LANG_NAMES_FULL, but this printing has no such version.
    expect(screen.queryByRole('button', { name: /Phyrexian/ })).toBe(null)
  })

  it('keeps the stored language selectable even when Scryfall omits it', async () => {
    stubLanguageSearch(['en', 'ja'])
    render(<Editable card={{ ...CARD, set_code: 'lng', collector_number: '6', language: 'la' }} />)

    await userEvent.click(screen.getByRole('button', { name: 'Latin' }))

    await waitFor(() => expect(screen.getByRole('button', { name: /Japanese/ })).toBeTruthy())
    // Trigger + option: the stored value survives in the list Scryfall didn't report.
    expect(screen.getAllByRole('button', { name: /Latin/ }).length).toBe(2)
  })

  it('falls back to the full language list when the lookup fails', async () => {
    // Default beforeEach fetch stub returns { ok: false } for every request.
    render(<Editable card={{ ...CARD, set_code: 'lng', collector_number: '7' }} />)

    await userEvent.click(screen.getByRole('button', { name: 'English' }))

    await waitFor(() => expect(screen.getByRole('button', { name: /Phyrexian/ })).toBeTruthy())
  })

  it('commits the buy price on blur, and skips the write when unchanged', async () => {
    const { putCards } = await import('../lib/db')
    render(<Editable card={{ ...CARD, set_code: 'lng', collector_number: '8' }} />)

    const input = document.querySelector('[name="card-detail-buy-price"]')
    await userEvent.click(input)
    await userEvent.click(document.body)
    expect(putCards).not.toHaveBeenCalled()  // blurred without editing

    await userEvent.type(input, '12.5')
    await userEvent.click(document.body)
    await waitFor(() => expect(putCards).toHaveBeenCalledWith([
      expect.objectContaining({ purchase_price: 12.5 }),
    ]))
  })

  // Prev/Next swaps the card prop in place. The previous card's fetched data
  // must never render against the new card, and the text waits for the full
  // card so it changes once rather than cached-then-full.
  describe('stepping to a card whose data is still loading', () => {
    const CARD_A = { ...CARD, id: 'step-a', set_code: 'stpa', collector_number: '7' }
    const CARD_B = { ...CARD, id: 'step-b', name: 'Second Card', set_code: 'stpb', collector_number: '8' }
    const FULL_A = { ...SF_CARD, oracle_text: 'Text of the first card.', flavor_text: 'Flavor of the first card.' }

    it('hides the hero until the new card is in, and never shows the previous card', async () => {
      let resolveB
      vi.stubGlobal('fetch', vi.fn(url => (String(url).includes('/stpa/')
        ? Promise.resolve({ ok: true, json: async () => FULL_A })
        : new Promise(resolve => { resolveB = resolve }))))

      const { container, rerender } = render(<Detail card={CARD_A} />)
      await screen.findByText('Flavor of the first card.')
      const hero = () => container.querySelector('[class*="detailHero"]')
      expect(hero().className).not.toMatch(/detailHeroPending/)

      rerender(<Detail card={CARD_B} sfCard={{ ...SF_CARD, name: 'Second Card' }} />)
      expect(screen.queryByText('Flavor of the first card.')).toBe(null)
      expect(screen.queryByText('Text of the first card.')).toBe(null)
      expect(hero().className).toMatch(/detailHeroPending/)

      resolveB({ ok: true, json: async () => ({ ...SF_CARD, name: 'Second Card', flavor_text: 'Flavor of the second card.' }) })
      await screen.findByText('Flavor of the second card.')
      expect(hero().className).not.toMatch(/detailHeroPending/)
    })

    it('shows what it has once the wait runs out', async () => {
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
      const { container } = render(<Detail card={{ ...CARD, id: 'slow', set_code: 'slow', collector_number: '1' }} />)
      const hero = () => container.querySelector('[class*="detailHero"]')
      expect(hero().className).toMatch(/detailHeroPending/)
      await waitFor(() => expect(hero().className).not.toMatch(/detailHeroPending/), { timeout: 1500 })
      expect(screen.getByText('A card used to verify conditional detail rendering.')).toBeTruthy()
    })
  })
})
