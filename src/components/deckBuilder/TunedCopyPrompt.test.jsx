// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TunedCopyPrompt from './TunedCopyPrompt'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function setup(tunedCopyId = 'new-deck') {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const onReview = vi.fn()
  render(
    <MemoryRouter initialEntries={[{ pathname: '/builder/new-deck', state: { tunedCopyId } }]}>
      <TunedCopyPrompt deck={{ id: 'new-deck', name: 'Elves tuned 1' }} onReview={onReview} />
    </MemoryRouter>,
  )
  return onReview
}

describe('TunedCopyPrompt', () => {
  it('only appears on the newly saved deck', () => {
    setup('other-deck')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('explains the private copy and dismisses without starting a collection deck', async () => {
    const onReview = setup()
    const dialog = screen.getByRole('dialog', { name: 'Private builder deck saved' })
    expect(dialog.textContent).toContain('Elves tuned 1')
    expect(dialog.textContent).toContain('original deck and your collection are unchanged')
    expect(onReview).not.toHaveBeenCalled()
    await userEvent.setup().click(screen.getByRole('button', { name: 'View deck' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onReview).not.toHaveBeenCalled()
  })

  it('opens the separate collection review only on request', async () => {
    const onReview = setup()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Make Collection Deck' }))
    expect(onReview).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
