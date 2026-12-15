// Per-key cache with in-flight sharing for batched lookups by name.
//
// The deck builder re-requested recommendation metadata for every distinct
// deck name on each name change: growing a deck from 80 to 90 names one edit at
// a time sent 935 names where 90 would do. Here each key is fetched once, a key
// already being fetched joins that request (so A+B and B+C in flight together
// submit B once), and only the keys nobody has asked for go to the fetcher.
//
// Misses are not cached: the batched fetcher keeps partial results when a slice
// fails, so "not returned" can mean either "no such card" or "that slice timed
// out", and only a later request can tell them apart.

export function createKeyedLookupCache({
  fetchMany,          // async (keys[]) => rows[]; may return a partial result
  keyOfRow,           // row => key it answers for
  ttlMs = 6 * 60 * 60 * 1000,
  maxEntries = 3000,
  now = () => Date.now(),
}) {
  const resolved = new Map() // key → { row, at }; Map order doubles as LRU order
  const inflight = new Map() // key → Promise<row | undefined>

  function readFresh(key) {
    const hit = resolved.get(key)
    if (!hit) return undefined
    if (now() - hit.at > ttlMs) {
      resolved.delete(key)
      return undefined
    }
    resolved.delete(key)
    resolved.set(key, hit)
    return hit
  }

  function store(key, row) {
    resolved.delete(key)
    resolved.set(key, { row, at: now() })
    while (resolved.size > maxEntries) {
      resolved.delete(resolved.keys().next().value)
    }
  }

  function startFetch(keys) {
    const batch = fetchMany(keys).then(rows => {
      const byKey = new Map()
      for (const row of rows || []) {
        const key = keyOfRow(row)
        if (key != null && !byKey.has(key)) byKey.set(key, row)
      }
      for (const [key, row] of byKey) store(key, row)
      return byKey
    })
    for (const key of keys) {
      const own = batch.then(byKey => byKey.get(key))
      // Settle the in-flight entry whatever happens, so a failed key is
      // retryable on the next call instead of pending forever.
      inflight.set(key, own)
      own.then(() => {}, () => {}).finally(() => {
        if (inflight.get(key) === own) inflight.delete(key)
      })
    }
  }

  // Resolves to the rows found for `keys` (one per key, in request order).
  // Rejects only when nothing could be answered and a fetch failed, matching
  // the batched fetcher's own contract.
  async function lookup(keys) {
    const unique = [...new Set((keys || []).filter(key => key != null && key !== ''))]
    if (!unique.length) return []
    const missing = unique.filter(key => !readFresh(key) && !inflight.has(key))
    if (missing.length) startFetch(missing)

    const settled = await Promise.allSettled(unique.map(key => {
      const hit = readFresh(key)
      if (hit) return Promise.resolve(hit.row)
      return inflight.get(key) || Promise.resolve(undefined)
    }))

    const rows = []
    const seen = new Set()
    let lastError = null
    for (const result of settled) {
      if (result.status === 'rejected') { lastError = result.reason; continue }
      const row = result.value
      if (row && !seen.has(row)) { seen.add(row); rows.push(row) }
    }
    if (!rows.length && lastError) throw lastError
    return rows
  }

  return {
    lookup,
    clear() { resolved.clear() },
    get size() { return resolved.size },
  }
}
