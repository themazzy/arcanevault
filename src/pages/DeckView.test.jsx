// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import DeckViewPage from './DeckView'
import { fetchDeckForView } from '../lib/deckViewData'
import { useAuth } from '../components/Auth'
import { BRACKET_RULES_ID } from '../lib/commanderBracketRules'
import { useOfficialAccounts } from '../lib/officialAccounts'

vi.mock('../components/Auth', () => ({ useAuth: vi.fn() }))
vi.mock('../lib/officialAccounts', () => ({ useOfficialAccounts: vi.fn() }))
vi.mock('../lib/deckSync', () => ({ fetchDeckBracketStates: async () => [] }))
vi.mock('../components/SettingsContext', () => ({ useSettings: () => ({ price_source: 'cardmarket_trend' }) }))
vi.mock('../lib/supabase', () => ({ sb: {
  rpc: async name => ({ data: name === 'get_deck_og_meta' ? { creator: 'Avery' } : 'Avery' }),
} }))
vi.mock('../lib/deckViewData', () => ({ fetchDeckForView: vi.fn() }))
vi.mock('../lib/sharedCardPrices', () => ({ loadCardMapWithSharedPrices: async () => ({}) }))
vi.mock('../components/community/DeckSocial', () => ({
  DeckComments: () => <p>Discussion</p>,
  DeckLikeButton: () => <button>Like</button>,
}))
vi.mock('../components/DeckStats', async importOriginal => ({
  ...await importOriginal(),
  default: ({ cards }) => <p>Stats for {cards.length} rows</p>,
}))

const example = {
  deck: { id: 'a', name: 'Knights', user_id: 'owner', type: 'builder_deck' },
  meta: { format: 'commander', is_public: true, description: 'A deck primer.' },
  cards: [
    { id: 1, name: 'Darien', qty: 1, type_line: 'Creature', is_commander: true, image_uri: '/darien.jpg' },
    { id: 2, name: 'Plains', qty: 12, type_line: 'Basic Land', image_uri: '/plains.jpg' },
    { id: 3, name: 'Sol Ring', qty: 1, type_line: 'Artifact', board: 'maybe' },
  ],
}

function openDeck(query = '?style=fantasy') {
  render(
    <MemoryRouter initialEntries={['/d/a' + query]}>
      <Routes><Route path="/d/:id" element={<DeckViewPage />} /></Routes>
    </MemoryRouter>
  )
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  useAuth.mockReturnValue({ user: null })
  useOfficialAccounts.mockReturnValue(new Map())
  fetchDeckForView.mockResolvedValue(example)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('public deck layouts', () => {
  it('shows official authors and current bracket labels in the preview', async () => {
    useOfficialAccounts.mockReturnValue(new Map([['owner', 'Deckloom']]))
    fetchDeckForView.mockResolvedValue({
      ...example, meta: { ...example.meta, bracket: 2, bracketRules: BRACKET_RULES_ID },
    })
    openDeck()
    expect(await screen.findByLabelText('Official Deckloom account')).toBeTruthy()
    expect(screen.getByText(/^Bracket 2 · /)).toBeTruthy()
  })

  it('keeps pre-December bracket numbers out of the preview', async () => {
    fetchDeckForView.mockResolvedValue({
      ...example, meta: { ...example.meta, bracket: 4, bracketManual: true },
    })
    openDeck()
    expect(await screen.findByRole('heading', { name: 'Knights' })).toBeTruthy()
    expect(screen.queryByText(/^Bracket 4/)).toBeNull()
  })

  it.each(['', '?style=unknown'])('keeps classic as the default for /d/a%s', async query => {
    openDeck(query)
    expect(await screen.findByText('Find Combos')).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Classic/ })).toBeNull()
    expect(screen.getByText('Stats for 2 rows')).toBeTruthy()
  })

  it('allows comparison on the same deck while preserving other parameters', async () => {
    openDeck('?from=profile&style=fantasy')
    const classic = await screen.findByRole('link', { name: 'Classic view' })
    expect(classic.getAttribute('href')).toBe('/d/a?from=profile')
    expect(await screen.findByRole('link', { name: 'Avery' })).toBeTruthy()
    fireEvent.click(classic)
    expect(await screen.findByText('Find Combos')).toBeTruthy()
    expect(screen.getByText('Stats for 2 rows')).toBeTruthy()
    expect(fetchDeckForView).toHaveBeenCalledTimes(1)
  })

  it('separates boards, counts copies, and exports every board even during a search', async () => {
    openDeck()
    const main = await screen.findByRole('button', { name: 'Mainboard 13' })
    expect(main.getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText('Sol Ring')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Maybeboard 1' }))
    expect(screen.getByText('Sol Ring')).toBeTruthy()
    expect(screen.queryByText('Plains')).toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: /Search/ }), { target: { value: 'Plains' } })
    expect(screen.getByText(/No cards match/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy decklist' }))
    const decklist = within(screen.getByRole('dialog')).getByRole('textbox').value
    expect(decklist).toContain('1 Darien')
    expect(decklist).toContain('12 Plains')
    expect(decklist).toContain('// Maybeboard\n1 Sol Ring')
  })

  it.each([
    ['Group', 'Type', 'Color'],
    ['Sort', 'Price ↓', 'Mana Value ↑'],
    ['Size', 'Medium', 'Large'],
  ])('shows the current %s setting and closes after a choice', async (label, current, next) => {
    openDeck()
    const trigger = await screen.findByRole('button', { name: `${label}: ${current}` })
    fireEvent.click(trigger)
    const menu = within(screen.getByRole('group', { name: label }))
    expect(menu.getByRole('button', { pressed: true }).textContent).toBe(current)
    fireEvent.click(menu.getByRole('button', { name: next }))
    expect(screen.getByRole('button', { name: `${label}: ${next}`, expanded: false })).toBeTruthy()
  })

  it.each([
    ['deck cover', '/cover.jpg', '/cover.jpg'],
    ['commander', null, '/darien.jpg'],
  ])('shows the %s as a static banner without illustration controls', async (_, coverArtUri, expected) => {
    fetchDeckForView.mockResolvedValue({
      ...example,
      meta: { ...example.meta, coverArtUri },
      cards: [example.cards[1], example.cards[0]],
    })
    openDeck()
    const main = await screen.findByRole('main')
    expect(main.querySelector('img[fetchpriority="high"]').getAttribute('src')).toBe(expected)
    expect(screen.queryByRole('button', { name: /illustration/i })).toBeNull()
  })

  it('keeps the preview URL and exposes the primer', async () => {
    openDeck()
    fireEvent.click(await screen.findByRole('button', { name: 'Primer' }))
    expect(screen.getByText('A deck primer.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    expect(screen.getByRole('textbox', { name: 'Deck link' }).value).toMatch(/\/d\/a\?style=fantasy$/)
  })

  it('retains the owner action and hides public actions on a private deck with no art', async () => {
    useAuth.mockReturnValue({ user: { id: 'owner' } })
    fetchDeckForView.mockResolvedValue({ ...example, meta: { is_public: false }, cards: [] })
    openDeck()
    expect(await screen.findByText('This deck has no cards yet.')).toBeTruthy()
    expect(screen.getByRole('link', { name: /builder/i }).getAttribute('href')).toBe('/builder/a')
    expect(screen.queryByText('Share')).toBeNull()
    expect(screen.queryByText('Comments')).toBeNull()
    expect(screen.queryByText('Like')).toBeNull()
  })
})
