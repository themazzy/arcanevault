import { describe, it, expect, vi } from 'vitest'
import { createKeyedLookupCache } from './keyedLookupCache'

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const row = name => ({ requested_name: name, name })

describe('createKeyedLookupCache', () => {
  it('asks the fetcher only for keys it has not resolved yet', async () => {
    const fetchMany = vi.fn(async keys => keys.map(row))
    const cache = createKeyedLookupCache({ fetchMany, keyOfRow: r => r.requested_name })

    // 80 names, then ten edits that each add one: the old effect resent the
    // whole deck every time (935 names); per-key caching sends 90.
    const deck = Array.from({ length: 80 }, (_, i) => `Card ${i}`)
    await cache.lookup(deck)
    for (let i = 80; i < 90; i++) {
      deck.push(`Card ${i}`)
      const rows = await cache.lookup(deck)
      expect(rows).toHaveLength(deck.length)
    }

    const sent = fetchMany.mock.calls.reduce((n, [keys]) => n + keys.length, 0)
    expect(sent).toBe(90)
    expect(fetchMany).toHaveBeenCalledTimes(11)
  })

  it('shares one in-flight request per key between overlapping callers', async () => {
    const pending = []
    const fetchMany = vi.fn(keys => {
      const d = deferred()
      pending.push({ keys, d })
      return d.promise
    })
    const cache = createKeyedLookupCache({ fetchMany, keyOfRow: r => r.requested_name })

    const first = cache.lookup(['A', 'B'])
    const second = cache.lookup(['B', 'C'])
    expect(fetchMany.mock.calls.map(([keys]) => keys)).toEqual([['A', 'B'], ['C']])

    pending[0].d.resolve([row('A'), row('B')])
    pending[1].d.resolve([row('C')])
    expect((await first).map(r => r.name)).toEqual(['A', 'B'])
    expect((await second).map(r => r.name)).toEqual(['B', 'C'])
  })

  it('leaves a failed or unanswered key retryable', async () => {
    let calls = 0
    const fetchMany = vi.fn(async keys => {
      calls += 1
      if (calls === 1) throw new Error('statement timeout')
      return keys.filter(k => k !== 'Missing').map(row)
    })
    const cache = createKeyedLookupCache({ fetchMany, keyOfRow: r => r.requested_name })

    await expect(cache.lookup(['A'])).rejects.toThrow('statement timeout')
    expect((await cache.lookup(['A', 'Missing'])).map(r => r.name)).toEqual(['A'])
    await cache.lookup(['A', 'Missing'])
    // A is cached after the retry; Missing was asked for again.
    expect(fetchMany.mock.calls.map(([keys]) => keys)).toEqual([['A'], ['A', 'Missing'], ['Missing']])
  })

  it('returns what it has when only part of a lookup fails', async () => {
    const fetchMany = vi.fn(async keys => {
      if (keys.includes('B')) throw new Error('boom')
      return keys.map(row)
    })
    const cache = createKeyedLookupCache({ fetchMany, keyOfRow: r => r.requested_name })
    await cache.lookup(['A'])
    expect((await cache.lookup(['A', 'B'])).map(r => r.name)).toEqual(['A'])
  })

  it('refetches after the TTL and evicts the least recently used past the cap', async () => {
    let t = 0
    const fetchMany = vi.fn(async keys => keys.map(row))
    const cache = createKeyedLookupCache({
      fetchMany, keyOfRow: r => r.requested_name, ttlMs: 100, maxEntries: 2, now: () => t,
    })
    await cache.lookup(['A', 'B'])
    await cache.lookup(['A']) // A is now most recently used
    await cache.lookup(['C']) // evicts B
    expect(cache.size).toBe(2)
    await cache.lookup(['B'])
    t = 500
    await cache.lookup(['B'])
    expect(fetchMany.mock.calls.map(([keys]) => keys)).toEqual([['A', 'B'], ['C'], ['B'], ['B']])
  })
})
