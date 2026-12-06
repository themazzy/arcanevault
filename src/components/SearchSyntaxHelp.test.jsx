// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SearchSyntaxHelp } from './SearchSyntaxHelp'
import { EMPTY_FILTERS, FilterBar } from './CardComponents'

afterEach(cleanup)

describe('SearchSyntaxHelp', () => {
  it('opens the reference and hands a tapped example back', async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    render(<SearchSyntaxHelp context="scryfall" onPick={onPick} />)

    await user.click(screen.getByRole('button', { name: 'Search syntax help' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Search syntax')).toBeTruthy()
    // Scryfall-only keywords are listed in the Scryfall context…
    expect(within(dialog).getAllByText('wm:').length).toBeGreaterThan(0)

    await user.click(within(dialog).getByRole('button', { name: /f:modern\s*Modern-legal/ }))
    expect(onPick).toHaveBeenCalledWith('f:modern')
    expect(screen.queryByRole('dialog')).toBe(null)
  })

  it('lists only what the owned-card filter can answer in the collection context', async () => {
    const user = userEvent.setup()
    render(<SearchSyntaxHelp context="collection" onPick={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Search syntax help' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByText('wm:')).toBe(null)
    expect(within(dialog).getAllByText('qty:').length).toBeGreaterThan(0)
  })

  it('filters the reference as you type', async () => {
    const user = userEvent.setup()
    render(<SearchSyntaxHelp context="scryfall" />)
    await user.click(screen.getByRole('button', { name: 'Search syntax help' }))
    await user.type(screen.getByPlaceholderText('Find a keyword…'), 'shockland')
    expect(screen.getAllByText('is:shockland').length).toBeGreaterThan(0)
    expect(screen.queryByText('wm:')).toBe(null)
    expect(screen.queryByText('Basics')).toBe(null)
  })
})

describe('FilterBar syntax notice', () => {
  const base = {
    setSearch: vi.fn(), sort: 'name', setSort: vi.fn(),
    filters: { ...EMPTY_FILTERS }, setFilters: vi.fn(),
  }

  it('names terms the collection filter cannot answer', () => {
    render(<FilterBar {...base} search="t:goblin wm:orzhov" mode="collection" />)
    expect(screen.getByRole('status').textContent).toMatch(/ignored: wm:orzhov/)
  })

  it('stays quiet for plain text and in lookup mode', () => {
    render(<FilterBar {...base} search="goblin" mode="collection" />)
    expect(screen.queryByRole('status')).toBe(null)
    cleanup()
    render(<FilterBar {...base} search="wm:orzhov" mode="lookup" />)
    expect(screen.queryByRole('status')).toBe(null)
  })
})
