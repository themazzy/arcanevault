// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import BracketBadge from './BracketBadge'
import styles from './BracketBadge.module.css'

const analysis = {
  bracket: 2,
  reasons: [],
  gameChangers: [],
  massLandDenial: [],
  extraTurns: [],
  twoCardCombos: [],
  tutors: [],
  fastMana: [],
  combosChecked: false,
}

afterEach(cleanup)

describe('BracketBadge', () => {
  it('runs the combo check without forwarding the click event as a deck override', () => {
    const onCheck = vi.fn()
    render(
      <BracketBadge
        analysis={analysis}
        bracket={2}
        combos={{ fetched: false, loading: false, onCheck }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /battlecruiser/i }))
    fireEvent.click(screen.getByRole('button', { name: /run combo check/i }))

    expect(onCheck).toHaveBeenCalledOnce()
    expect(onCheck).toHaveBeenCalledWith()
  })

  it.each([
    [[], 'No combos found.', 'comboCheckEmpty'],
    [[['Card A', 'Card B']], 'Found 1 combo.', 'comboCheckSuccess'],
    [[['Card A', 'Card B'], ['Card C', 'Card D']], 'Found 2 combos.', 'comboCheckSuccess'],
  ])('keeps the check button visible and reports the result for %j', (nameLists, message, toneClass) => {
    const onCheck = vi.fn()
    render(
      <BracketBadge
        analysis={{ ...analysis, combosChecked: true }}
        bracket={2}
        combos={{ fetched: true, loading: false, nameLists, onCheck }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /battlecruiser/i }))
    const status = screen.getByRole('status')
    expect(status.textContent).toBe(message)
    expect(status.classList.contains(styles[toneClass])).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Recheck combos' }))
    expect(onCheck).toHaveBeenCalledOnce()
    expect(onCheck).toHaveBeenCalledWith()
  })

  it('keeps the popover open after setting or resetting a manual bracket', () => {
    const onOverride = vi.fn()
    const { rerender } = render(
      <BracketBadge
        analysis={analysis}
        bracket={2}
        isOverridden={false}
        onOverride={onOverride}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /battlecruiser/i }))
    fireEvent.click(screen.getByTitle('High-Power'))
    expect(onOverride).toHaveBeenLastCalledWith(4)
    expect(screen.getByText('Set manually')).toBeTruthy()

    rerender(
      <BracketBadge
        analysis={analysis}
        bracket={4}
        isOverridden
        onOverride={onOverride}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reset to auto' }))
    expect(onOverride).toHaveBeenLastCalledWith(null)
    expect(screen.getByText('Set manually')).toBeTruthy()
  })

  it('shows Game Changer and Permanent Fast Mana counts against the bracket caps', () => {
    render(
      <BracketBadge
        analysis={{
          ...analysis,
          bracket: 4,
          gameChangers: ['Ancient Tomb', 'Chrome Mox', 'Mana Vault', 'Rhystic Study', 'Demonic Tutor'],
          permanentFastMana: ['Ancient Tomb', 'Chrome Mox', 'Mana Vault'],
        }}
        bracket={4}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /high-power/i }))
    expect(screen.getByText('Game Changers').textContent).toContain('5 / 6')
    expect(screen.getByText('Permanent Fast Mana').textContent).toContain('3 / 3')
  })

  it('shows no cap at Unlimited', () => {
    render(
      <BracketBadge
        analysis={{ ...analysis, bracket: 5, gameChangers: ['Rhystic Study'] }}
        bracket={5}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /unlimited/i }))
    expect(screen.getByText('Game Changers').textContent).toBe('Game Changers1')
  })

  it('shows an unreviewed pre-December choice with its old label, and keeps the estimate on request', () => {
    const onOverride = vi.fn()
    render(<BracketBadge analysis={{ ...analysis, bracket: 3 }} bracket={3} legacy={4} onOverride={onOverride} />)

    const pill = screen.getByRole('button', { name: /clash/i })
    expect(pill.textContent).toContain('review')
    fireEvent.click(pill)
    expect(screen.getByText(/Legacy B4 Optimized/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /keep the estimate \(bracket 3\)/i }))
    expect(onOverride).toHaveBeenCalledWith(null)
  })

  it('shows the legacy note read-only when the viewer cannot choose', () => {
    render(<BracketBadge analysis={analysis} bracket={2} legacy={5} />)
    fireEvent.click(screen.getByRole('button', { name: /battlecruiser/i }))
    expect(screen.getByText(/Legacy B5 cEDH/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /keep the estimate/i })).toBeNull()
  })
})
