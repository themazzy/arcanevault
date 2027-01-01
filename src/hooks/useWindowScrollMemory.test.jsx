// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useNavigate, useSearchParams } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWindowScrollMemory, useWindowScrollReset } from './useWindowScrollMemory'

function Reset() { useWindowScrollReset(); return null }

function List() {
  useWindowScrollMemory(true)
  const [, setParams] = useSearchParams()
  return (
    <>
      <Link to="/sets/cmd">Open set</Link>
      <button type="button" onClick={() => setParams({ q: 'x' })}>Filter</button>
    </>
  )
}

function SetPage() {
  useWindowScrollMemory(true)
  const navigate = useNavigate()
  return <button type="button" onClick={() => navigate(-1)}>Back</button>
}

const renderApp = () => render(
  <MemoryRouter initialEntries={['/sets']}>
    <Reset />
    <Routes>
      <Route path="/sets" element={<List />} />
      <Route path="/sets/:code" element={<SetPage />} />
    </Routes>
  </MemoryRouter>,
)

// jsdom has no layout: scrollTo only records where it was asked to go.
const scrollWindow = y => {
  window.scrollY = y
  fireEvent.scroll(window)
}

beforeEach(() => {
  sessionStorage.clear()
  window.scrollY = 0
  vi.stubGlobal('requestAnimationFrame', cb => { cb(); return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  window.scrollTo = vi.fn((x, y) => { window.scrollY = y })
})
afterEach(cleanup)

describe('window scroll between public pages', () => {
  it('opens a linked page at the top and returns to the list where it was left', async () => {
    renderApp()
    scrollWindow(1800)

    fireEvent.click(screen.getByText('Open set'))
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 0)

    scrollWindow(400)
    await act(async () => { fireEvent.click(screen.getByText('Back')) })
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 1800)
  })

  it('leaves the position alone when only the query string changes', () => {
    renderApp()
    scrollWindow(900)
    fireEvent.click(screen.getByText('Filter'))
    expect(window.scrollTo).not.toHaveBeenCalled()
  })
})
