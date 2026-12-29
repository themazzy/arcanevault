// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import AutoFillResult from './AutoFillResult'

afterEach(cleanup)

it('counts basic lands once, shows budget and routes each enabled action', () => {
  const actions = { onUndo: vi.fn(), onDone: vi.fn(), onPlaytest: vi.fn() }
  render(<AutoFillResult {...actions} result={{ added: 16, basics: 8, spent: 12, left: 0 }} totalBudget={25} />)
  expect(screen.getByText('24')).toBeTruthy()
  expect(screen.getByText('8')).toBeTruthy()
  expect(screen.getByText('€12.00 of €25.00')).toBeTruthy()
  for (const [label, handler] of Object.entries(actions)) {
    fireEvent.click(screen.getByText(label.slice(2)))
    expect(handler).toHaveBeenCalledOnce()
  }
})

it('reports a shortfall, missing prices and skipped cards without promising undo', () => {
  const change = vi.fn()
  render(<AutoFillResult result={{ added: 3, basics: 0, left: 7, skippedNames: ['Sol Ring'], comboCheck: 'failed' }}
    maxPrice={1} budgetExcluded={{ overCap: 4, unpriced: 2 }} nextBudgetTier={2} onChangeLimit={change} />)
  expect(screen.getByText('Deck partially filled')).toBeTruthy()
  expect(screen.getByText(/7 slots remain/)).toBeTruthy()
  expect(screen.getByText(/Sol Ring/)).toBeTruthy()
  expect(screen.getByText(/Commander Spellbook/)).toBeTruthy()
  expect(screen.getByText(/4 cards exceeded.*Skipped 2 cards without prices/)).toBeTruthy()
  expect(screen.queryByText('Undo')).toBeNull()
  fireEvent.click(screen.getByText(/Raise to/))
  expect(change).toHaveBeenCalledWith(2)
})

it('blocks all actions while an undo is pending', () => {
  render(<AutoFillResult result={{ added: 3, basics: 2, left: 0 }} onUndo={vi.fn()} onPlaytest={vi.fn()} undoing
    maxPrice={3} budgetExcluded={{ overCap: 2, unpriced: 0 }} nextBudgetTier={null} />)
  expect(screen.getAllByRole('button')).toHaveLength(4)
  for (const button of screen.getAllByRole('button')) expect(button.disabled).toBe(true)
})

it('does not claim the deck was built when no cards were added', () => {
  render(<AutoFillResult result={{ added: 0, basics: 0, left: 0 }} onPlaytest={vi.fn()} />)
  expect(screen.getByText('No cards added')).toBeTruthy()
  expect(screen.queryByText('Playtest')).toBeNull()
})
