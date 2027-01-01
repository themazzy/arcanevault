// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fetchUpcomingSets = vi.fn()
const fetchReleasedSets = vi.fn()

vi.mock('../lib/upcomingSets', async () => {
  const actual = await vi.importActual('../lib/upcomingSets')
  return {
    ...actual,
    fetchUpcomingSets: (...args) => fetchUpcomingSets(...args),
    fetchReleasedSets: (...args) => fetchReleasedSets(...args),
  }
})

const { default: UpcomingSetsPage } = await import('./UpcomingSets')

const set = (over = {}) => ({
  code: 'trk',
  name: 'Star Trek',
  set_type: 'expansion',
  released_at: '2099-11-13',
  card_count: 135,
  icon_svg_uri: 'https://svgs.scryfall.io/sets/trk.svg',
  ...over,
})

const renderPage = (path = '/sets') => render(<MemoryRouter initialEntries={[path]}><UpcomingSetsPage /></MemoryRouter>)

beforeEach(() => { fetchUpcomingSets.mockReset(); fetchReleasedSets.mockReset() })
afterEach(cleanup)

describe('UpcomingSetsPage', () => {
  it('lists each announced set with its release date and countdown', async () => {
    fetchUpcomingSets.mockResolvedValue([set()])
    renderPage()

    await waitFor(() => expect(screen.getByText('Star Trek')).toBeTruthy())
    expect(screen.getByText('Expansion')).toBeTruthy()
    expect(screen.getByText('135 printings revealed')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Star Trek/ }).getAttribute('href')).toBe('/sets/trk')
  })

  // The whole point of the page: a set opens in DeckLoom, not on Scryfall.
  it('never links a set out to Scryfall', async () => {
    fetchUpcomingSets.mockResolvedValue([set()])
    renderPage()

    await waitFor(() => expect(screen.getByText('Star Trek')).toBeTruthy())
    const setLinks = screen.getAllByRole('link').map(a => a.getAttribute('href'))
    expect(setLinks.some(href => href?.includes('scryfall.com/sets'))).toBe(false)
  })

  it('nests a companion product under the set it ships with', async () => {
    fetchUpcomingSets.mockResolvedValue([
      set(),
      set({ code: 'trc', name: 'Star Trek Commander', set_type: 'commander', parent_set_code: 'trk', card_count: 41 }),
    ])
    renderPage()

    await waitFor(() => expect(screen.getByText('Star Trek Commander')).toBeTruthy())
    expect(screen.getAllByRole('article')).toHaveLength(1)
  })

  it('has its own way back home, since it sits outside the app shell', async () => {
    fetchUpcomingSets.mockResolvedValue([set()])
    renderPage()
    await waitFor(() => expect(screen.getByText('Star Trek')).toBeTruthy())
    expect(screen.getByRole('link', { name: /Home/ }).getAttribute('href')).toBe('/')
  })

  it('says so plainly when nothing is announced', async () => {
    fetchUpcomingSets.mockResolvedValue([])
    renderPage()
    await waitFor(() => expect(screen.getByText(/No sets have been announced/i)).toBeTruthy())
  })

  it('reports a failed fetch instead of spinning forever', async () => {
    fetchUpcomingSets.mockRejectedValue(new Error('offline'))
    renderPage()
    await waitFor(() => expect(screen.getByText(/Could not load the release calendar/i)).toBeTruthy())
  })

  it('lists released sets by year under the Released tab, each linking to its full set page', async () => {
    fetchReleasedSets.mockResolvedValue([
      set({ code: 'mh3', name: 'Modern Horizons 3', set_type: 'draft_innovation', released_at: '2024-06-14', card_count: 560 }),
      set({ code: 'lea', name: 'Limited Edition Alpha', set_type: 'core', released_at: '1993-08-05', card_count: 295 }),
    ])
    renderPage('/sets?tab=released')

    await waitFor(() => expect(screen.getByText('Modern Horizons 3')).toBeTruthy())
    expect(fetchUpcomingSets).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Released Sets' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '2024' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '1993' })).toBeTruthy()
    expect(screen.getByText('560 printings')).toBeTruthy()
    expect(screen.queryByText(/revealed/)).toBeNull()
    expect(screen.getByRole('link', { name: /Limited Edition Alpha/ }).getAttribute('href')).toBe('/sets/lea')
  })

  it('switches between the calendar and the archive from the tabs', async () => {
    fetchUpcomingSets.mockResolvedValue([set()])
    fetchReleasedSets.mockResolvedValue([set({ code: 'lea', name: 'Limited Edition Alpha', released_at: '1993-08-05' })])
    renderPage()

    await waitFor(() => expect(screen.getByText('Star Trek')).toBeTruthy())
    fireEvent.click(screen.getByRole('tab', { name: 'Released' }))
    await waitFor(() => expect(screen.getByText('Limited Edition Alpha')).toBeTruthy())
    expect(screen.queryByText('Star Trek')).toBeNull()
  })

  it('narrows the archive by set name or code', async () => {
    fetchReleasedSets.mockResolvedValue([
      set({ code: 'mh3', name: 'Modern Horizons 3', released_at: '2024-06-14' }),
      set({ code: 'lea', name: 'Limited Edition Alpha', released_at: '1993-08-05' }),
    ])
    renderPage('/sets?tab=released')

    await waitFor(() => expect(screen.getByText('Modern Horizons 3')).toBeTruthy())
    fireEvent.change(screen.getByPlaceholderText('Search set name or code'), { target: { value: 'lea' } })
    expect(screen.queryByText('Modern Horizons 3')).toBeNull()
    expect(screen.getByText('Limited Edition Alpha')).toBeTruthy()
    expect(screen.getByText('1 of 2 sets')).toBeTruthy()
  })
})
