// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }))

import InstallAppPrompt, { SHOW_DELAY_MS } from './InstallAppPrompt'
import { SNOOZE_KEY } from '../lib/installPrompt'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1'

const setUA = ua => Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true })

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  window.matchMedia = () => ({ matches: false })
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('InstallAppPrompt', () => {
  it('shows Add to Home Screen steps on an iPhone after the delay, and snoozes on close', () => {
    setUA(IPHONE)
    const onVisible = vi.fn()
    render(<MemoryRouter><InstallAppPrompt onVisibleChange={onVisible} /></MemoryRouter>)
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => { vi.advanceTimersByTime(SHOW_DELAY_MS) })
    expect(screen.getByRole('dialog').textContent).toMatch(/Add to Home Screen/)
    expect(onVisible).toHaveBeenLastCalledWith(true)

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(Number(localStorage.getItem(SNOOZE_KEY))).toBeGreaterThan(Date.now())
    expect(onVisible).toHaveBeenLastCalledWith(false)
  })

  it('on Android offers the web-app install and says the app is coming', async () => {
    setUA('Mozilla/5.0 (Linux; Android 15; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36')
    const { captureInstallPrompt } = await import('../lib/installPrompt')
    captureInstallPrompt()
    const event = new Event('beforeinstallprompt')
    event.prompt = vi.fn(() => Promise.resolve())
    event.userChoice = Promise.resolve({ outcome: 'accepted' })
    window.dispatchEvent(event)

    render(<MemoryRouter><InstallAppPrompt /></MemoryRouter>)
    act(() => { vi.advanceTimersByTime(SHOW_DELAY_MS) })
    expect(screen.getByRole('dialog').textContent).toMatch(/standalone Android app/)
    // The standalone app sits beside the web-app install, behind its own page.
    expect(screen.getByRole('link', { name: /test version/i }).getAttribute('href')).toBe('/android')

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Install' })) })
    expect(event.prompt).toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(Number(localStorage.getItem(SNOOZE_KEY))).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('shows nothing in an installed web app', () => {
    setUA(IPHONE)
    window.matchMedia = q => ({ matches: q === '(display-mode: standalone)' })
    render(<MemoryRouter><InstallAppPrompt /></MemoryRouter>)
    act(() => { vi.advanceTimersByTime(SHOW_DELAY_MS) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
