import { describe, it, expect, vi, afterEach } from 'vitest'
// Combo lookup (worker route + client helper) and the worker's allow-listed
// redirect follower. Worker modules are imported from cloudflare/ because
// vitest's include is scoped to src/**.
import {
  COMBOS_MAX_CARDS,
  COMBOS_MAX_NAME_LENGTH,
  buildComboCacheKey,
  sanitizeComboBody,
} from '../../cloudflare/og-worker/combos.js'
import { fetchWithinAllowList, isAllowedHttpsUrl, MAX_REDIRECT_HOPS } from '../../cloudflare/og-worker/redirects.js'
import { lookupCombos } from './comboLookup'

describe('sanitizeComboBody', () => {
  it('keeps only { card } names and drops everything else', () => {
    expect(sanitizeComboBody({
      commanders: [{ card: 'Atraxa, Praetors\' Voice', extra: 1 }, { card: 5 }, null],
      main: [{ card: ' Sol Ring ' }, 'Mana Crypt', { card: '' }],
      evil: 'x',
    })).toEqual({
      commanders: [{ card: 'Atraxa, Praetors\' Voice' }],
      main: [{ card: 'Sol Ring' }],
    })
  })

  it('returns null when there is nothing to look up', () => {
    expect(sanitizeComboBody(null)).toBeNull()
    expect(sanitizeComboBody({ commanders: [], main: [{ card: '  ' }] })).toBeNull()
    expect(sanitizeComboBody('nope')).toBeNull()
  })

  it('caps list sizes and name length', () => {
    const many = Array.from({ length: COMBOS_MAX_CARDS + 50 }, (_, i) => ({ card: `Card ${i}` }))
    const out = sanitizeComboBody({
      commanders: Array.from({ length: 9 }, (_, i) => ({ card: `Cmd ${i}` })),
      main: [{ card: 'x'.repeat(COMBOS_MAX_NAME_LENGTH + 40) }, ...many],
    })
    expect(out.commanders).toHaveLength(4)
    expect(out.main).toHaveLength(COMBOS_MAX_CARDS)
    expect(out.main[0].card).toHaveLength(COMBOS_MAX_NAME_LENGTH)
  })
})

describe('buildComboCacheKey', () => {
  it('builds an absolute GET-able URL from the hash', () => {
    expect(buildComboCacheKey('abc123')).toBe('https://combo-cache.deckloom.app/abc123')
    expect(() => new URL(buildComboCacheKey('abc123'))).not.toThrow()
  })
})

const ALLOWED = new Set(['edhrec.com', 'www.edhrec.com'])

function redirect(location, status = 301) {
  return new Response(null, { status, headers: location ? { location } : {} })
}

describe('isAllowedHttpsUrl', () => {
  it('needs https and an allowed host', () => {
    expect(isAllowedHttpsUrl(new URL('https://edhrec.com/a'), ALLOWED)).toBe(true)
    expect(isAllowedHttpsUrl(new URL('http://edhrec.com/a'), ALLOWED)).toBe(false)
    expect(isAllowedHttpsUrl(new URL('https://evil.example/a'), ALLOWED)).toBe(false)
    expect(isAllowedHttpsUrl(null, ALLOWED)).toBe(false)
  })
})

describe('fetchWithinAllowList', () => {
  it('follows redirects that stay on the allow-list, without auto-follow', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(redirect('/articles/x'))
      .mockResolvedValueOnce(redirect('https://www.edhrec.com/articles/x', 302))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
    const res = await fetchWithinAllowList('https://edhrec.com/a', { headers: {} }, ALLOWED, { fetchImpl })
    expect(await res.text()).toBe('ok')
    expect(fetchImpl.mock.calls.map(c => c[0])).toEqual([
      'https://edhrec.com/a',
      'https://edhrec.com/articles/x',
      'https://www.edhrec.com/articles/x',
    ])
    expect(fetchImpl.mock.calls.every(c => c[1].redirect === 'manual')).toBe(true)
  })

  it('refuses a hop off the allow-list or to plain http', async () => {
    for (const location of ['https://169.254.169.254/latest', 'http://edhrec.com/x', 'https://edhrec.com.evil.example/']) {
      const fetchImpl = vi.fn().mockResolvedValueOnce(redirect(location))
      expect(await fetchWithinAllowList('https://edhrec.com/a', {}, ALLOWED, { fetchImpl })).toBeNull()
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })

  it('refuses a starting URL off the allow-list without fetching', async () => {
    const fetchImpl = vi.fn()
    expect(await fetchWithinAllowList('https://evil.example/', {}, ALLOWED, { fetchImpl })).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('gives up on a redirect loop', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => redirect('https://edhrec.com/a'))
    expect(await fetchWithinAllowList('https://edhrec.com/a', {}, ALLOWED, { fetchImpl })).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_REDIRECT_HOPS + 1)
  })
})

describe('lookupCombos', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  const body = { commanders: [{ card: 'Kinnan, Bonder Prodigy' }], main: [{ card: 'Basalt Monolith' }] }

  it('uses the worker route in production', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ results: { included: [1] } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(lookupCombos(body, { isDev: false })).resolves.toEqual({ results: { included: [1] } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://deckloom.app/api/combos')
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'Content-Type': 'application/json' })
  })

  it('falls back to the edge function while the worker route is not deployed', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 405 }))
      .mockResolvedValueOnce(Response.json({ results: {} }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(lookupCombos(body, { isDev: false, accessToken: 'tok' })).resolves.toEqual({ results: {} })
    expect(fetchMock.mock.calls[1][0]).toMatch(/\/functions\/v1\/combo-proxy$/)
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer tok')
  })

  it('falls back on a network error', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ results: {} }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(lookupCombos(body, { isDev: false })).resolves.toEqual({ results: {} })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not retry a body the worker rejected', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 413 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(lookupCombos(body, { isDev: false })).rejects.toThrow('API 413')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('uses the Vite proxy in dev', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ results: {} }))
    vi.stubGlobal('fetch', fetchMock)
    await lookupCombos(body, { isDev: true })
    expect(fetchMock.mock.calls[0][0]).toBe('/api/combos/find-my-combos/')
  })
})
