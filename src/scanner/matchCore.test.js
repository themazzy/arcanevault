import { describe, it, expect } from 'vitest'
import { encodeHashPack, HashPackStore } from './hashPack.js'
import { createMatcher } from './matchCore.js'
import { hexToHash, hashToHex, hammingDistance } from './hashCore.js'
import { makeCards } from './hashPack.test.js'

// 3000 cards puts the store above the band-index threshold (2000), so these
// tests exercise the LSH candidate path, not just the full scan.
const CARDS = makeCards(3000, { seed: 7, sets: ['aaa', 'bbb', 'ccc', 'ddd'] })

function buildMatcher(cards = CARDS, chunkSize = 1300) {
  const store = new HashPackStore()
  for (let i = 0; i < cards.length; i += chunkSize) {
    store.appendChunkBuffer(encodeHashPack(cards.slice(i, i + chunkSize), 6))
  }
  return { store, matcher: createMatcher(store) }
}

function flipBits(hash, count, seed = 1) {
  const out = new Uint32Array(hash)
  for (let i = 0; i < count; i++) {
    const bit = (seed * 2654435761 + i * 40503) % 256
    out[bit >>> 5] ^= 1 << (bit & 31)
  }
  return out
}

/** Naive reference ranking straight from the source rows. */
function naiveBest(cards, query, colorQuery = null, allowedSets = null) {
  let best = null, bestDist = Infinity, second = null, secondDist = Infinity
  for (const card of cards) {
    if (allowedSets && !allowedSets.has(card.set_code)) continue
    const luma = hammingDistance(query, hexToHash(card.phash_hex))
    const d = colorQuery
      ? Math.round(0.65 * luma + 0.35 * hammingDistance(colorQuery, hexToHash(card.phash_hex2)))
      : luma
    if (d < bestDist) {
      second = best; secondDist = bestDist
      best = card; bestDist = d
    } else if (d < secondDist) {
      second = card; secondDist = d
    }
  }
  return { best, bestDist, second, secondDist }
}

describe('createMatcher', () => {
  it('preserves first encounter order at the band cutoff and clears scratch between queries', () => {
    const zero = '0'.repeat(64)
    const { matcher } = buildMatcher(CARDS.map(c => ({ ...c, phash_hex: zero, phash_full_hex: zero })))
    const query = hexToHash(zero)
    const result = matcher.match(query, null, query)
    expect(result.candidateCount).toBe(1500)
    expect(result.best.id).toBe(CARDS[0].scryfall_id)
    expect(result.second.id).toBe(CARDS[1].scryfall_id)
    expect(matcher.match(hexToHash('f'.repeat(64))).candidateCount).toBe(CARDS.length)
    expect(matcher.match(query, null, query)).toEqual(result)
  })

  it('finds the exact card for an unmodified stored hash', () => {
    const { matcher } = buildMatcher()
    const query = hexToHash(CARDS[1234].phash_hex)
    const result = matcher.match(query)
    expect(result.best.id).toBe(CARDS[1234].scryfall_id)
    expect(result.best.distance).toBe(0)
    expect(result.totalCount).toBe(3000)
  })

  it('never returns a Blank Card or an Unknown Event playtest card', () => {
    const cards = CARDS.map((c, i) => i === 1234 ? { ...c, name: 'Blank Card' }
      : i === 2345 ? { ...c, set_code: 'unk' } : c)
    const { matcher } = buildMatcher(cards)
    for (const idx of [1234, 2345]) {
      const result = matcher.match(hexToHash(cards[idx].phash_hex))
      expect(result.best.id).not.toBe(cards[idx].scryfall_id)
      expect(result.best.distance).toBeGreaterThan(0)
    }
    // Excluded under a locked set too, and on a store below the index size.
    expect(matcher.match(hexToHash(cards[2345].phash_hex), null, null, { allowedSets: new Set(['unk']) }).best).toBeNull()
    const small = buildMatcher(cards.slice(1200, 1300)).matcher.match(hexToHash(cards[1234].phash_hex))
    expect(small.best.id).not.toBe(cards[1234].scryfall_id)
    expect(buildMatcher().matcher.match(hexToHash(CARDS[1234].phash_hex)).best.id).toBe(CARDS[1234].scryfall_id)
  })

  it('ranks the real card beside an art card that won from the shortlist', () => {
    // The real card differs from the query in one bit of every band, so the
    // band index never lists it; the art card keeps every band and differs
    // by 32 bits elsewhere. The real card is closer and must still win.
    const query = hexToHash(CARDS[600].phash_hex)
    const flip = (bits) => { const h = new Uint32Array(query); for (let w = 0; w < 8; w++) for (const b of bits) h[w] ^= 1 << b; return h }
    const cards = CARDS.map((c, i) =>
      i === 600 ? { ...c, name: 'Test Dragon // Test Dragon', set_code: 'abbb', phash_hex: hashToHex(flip([6, 7, 22, 23])) }
        : i === 601 ? { ...c, name: 'Test Dragon', set_code: 'bbb', phash_hex: hashToHex(flip([0, 16])) } : c)
    const { matcher } = buildMatcher(cards)
    const result = matcher.match(query)
    expect(result.best.id).toBe(cards[601].scryfall_id)
    expect(result.best.distance).toBe(16)
    // An art card the camera actually sees is still found.
    expect(matcher.match(hexToHash(cards[600].phash_hex)).best.id).toBe(cards[600].scryfall_id)
    // Without its art set in the pack, `abbb` is an ordinary set.
    const plain = buildMatcher(cards.map(c => c.set_code === 'bbb' ? { ...c, set_code: 'eee' } : c)).matcher
    expect(plain.match(query).best.id).toBe(cards[600].scryfall_id)
  })

  it('finds the right card through the band index despite flipped bits', () => {
    const { matcher } = buildMatcher()
    for (const idx of [3, 500, 1500, 2999]) {
      const query = flipBits(hexToHash(CARDS[idx].phash_hex), 12, idx)
      const result = matcher.match(query)
      expect(result.best.id).toBe(CARDS[idx].scryfall_id)
      expect(result.best.distance).toBe(12)
    }
  })

  it('matches the naive reference when combining color distance', () => {
    const { matcher } = buildMatcher()
    const query = flipBits(hexToHash(CARDS[42].phash_hex), 8, 42)
    const colorQuery = flipBits(hexToHash(CARDS[42].phash_hex2), 6, 43)
    const result = matcher.match(query, colorQuery, null, { broadFallbackOnWeak: true })
    const ref = naiveBest(CARDS, query, colorQuery)
    expect(result.best.id).toBe(ref.best.scryfall_id)
    expect(result.best.distance).toBe(ref.bestDist)
  })

  it('recovers via the full-card hash when the art hash is destroyed (glare)', () => {
    const { matcher } = buildMatcher()
    // Art hash ~random (120 flipped bits), full-card hash nearly intact.
    const artQuery = flipBits(hexToHash(CARDS[321].phash_hex), 120, 999)
    const fullQuery = flipBits(hexToHash(CARDS[321].phash_full_hex), 6, 321)
    const withoutFull = matcher.match(artQuery, null, null, {})
    const withFull = matcher.match(artQuery, null, fullQuery, {})
    // The full-hash band index must surface the true card even though the
    // art bands can't, and the combined distance must rank it first.
    expect(withFull.best.id).toBe(CARDS[321].scryfall_id)
    expect(withFull.best.distance).toBeLessThan(withoutFull.best.distance)
  })

  it('respects locked sets and reports the locked-set source', () => {
    const { matcher } = buildMatcher()
    const target = CARDS[100] // set 'aaa'
    const query = flipBits(hexToHash(target.phash_hex), 10, 100)
    const otherSets = new Set(['bbb', 'ccc'])
    // weakDistance 0 forces the broad re-rank of the full allowed pool, making
    // the result exactly comparable to the naive full scan.
    const result = matcher.match(query, null, null, {
      allowedSets: otherSets,
      broadFallbackOnWeak: true,
      weakDistance: 0,
    })
    const ref = naiveBest(CARDS, query, null, otherSets)
    expect(result.best.id).toBe(ref.best.scryfall_id)
    expect(result.best.setCode).not.toBe('aaa')
    expect(result.fallback).toMatch(/locked-set/)
  })

  it('falls back to all sets when the locked-set result is weak', () => {
    const { matcher } = buildMatcher()
    const target = CARDS[100] // set 'aaa'
    const query = flipBits(hexToHash(target.phash_hex), 10, 100)
    const result = matcher.match(query, null, null, {
      allowedSets: new Set(['bbb', 'ccc']),
      allowSetFallback: true,
      broadFallbackOnWeak: true,
      weakDistance: 40, // random-hash distances (~128) are far above this
      weakGap: 8,
    })
    expect(result.best.id).toBe(target.scryfall_id)
    expect(result.fallback).toMatch(/all-sets-fallback/)
  })

  it('matchAll returns the best variant with its label', () => {
    const { matcher } = buildMatcher()
    const good = flipBits(hexToHash(CARDS[777].phash_hex), 6, 777)
    const noise = flipBits(hexToHash(CARDS[777].phash_hex), 120, 999)
    const result = matcher.matchAll([
      { hash: noise, label: 'standard' },
      { hash: good, label: 'foil' },
      { hash: null, label: 'dark' },
    ])
    expect(result.best.id).toBe(CARDS[777].scryfall_id)
    expect(result.bestLabel).toBe('foil')
  })

  it('handles an empty store', () => {
    const { matcher } = buildMatcher([])
    expect(matcher.match(new Uint32Array(8))).toEqual(
      { best: null, second: null, candidateCount: 0, totalCount: 0 },
    )
  })

  it('measures diffGap against the first different-name candidate', () => {
    // Two same-art reprints of one card: hashes 2 bits apart. The raw runner-
    // up gap collapses to ~2, but diffGap must reach past the reprint to the
    // nearest OTHER card (~random distance) — this is what lets the scanner
    // exit early on reprinted cards instead of burning the full ladder.
    const cards = makeCards(2400, { seed: 11, sets: ['aaa', 'bbb'] })
    const reprintA = { ...cards[100], name: 'Reprint Bolt' }
    const reprintB = {
      ...cards[101],
      name: 'Reprint Bolt',
      phash_hex: cards[100].phash_hex,      // same art → near-identical hashes
      phash_hex2: cards[100].phash_hex2,
      phash_full_hex: cards[100].phash_full_hex,
    }
    const all = [...cards]
    all[100] = reprintA
    all[101] = reprintB
    const { matcher } = buildMatcher(all)

    const query = flipBits(hexToHash(reprintA.phash_hex), 10, 5)
    const result = matcher.match(query)
    expect(result.best.name).toBe('Reprint Bolt')
    expect(result.second.name).toBe('Reprint Bolt')                       // raw #2 = the reprint
    expect(result.second.distance - result.best.distance).toBeLessThan(4) // raw gap collapsed
    expect(result.diffGap).toBeGreaterThan(40)                            // confidence gap intact
  })

  it('matchAll stops after a non-weak query instead of ranking fallbacks', () => {
    const { matcher } = buildMatcher()
    const strong = flipBits(hexToHash(CARDS[777].phash_hex), 6, 777)
    const alsoStrong = flipBits(hexToHash(CARDS[888].phash_hex), 6, 888)
    const result = matcher.matchAll([
      { hash: strong, label: 'standard' },
      { hash: alsoStrong, label: 'foil' },   // would win on distance ties — must not run
    ])
    expect(result.best.id).toBe(CARDS[777].scryfall_id)
    expect(result.bestLabel).toBe('standard')
  })

  it('ranks by tile distance on a v3 pack (lookalike-art discrimination)', () => {
    // Two "lookalike" cards: identical whole-art, color, and full hashes —
    // indistinguishable to the v7 formula — but different tile hashes.
    const cards = makeCards(2400, { seed: 21, sets: ['aaa', 'bbb'], tileGrid: 3 })
    const twin = {
      ...cards[201],
      scryfall_id: cards[201].scryfall_id.replace('0000', '9999'),
      name: 'Lookalike Twin',
      phash_hex: cards[200].phash_hex,
      phash_hex2: cards[200].phash_hex2,
      phash_full_hex: cards[200].phash_full_hex,
      // tiles stay cards[201]'s own → the only separating signal
    }
    const all = [...cards]
    all[201] = twin
    const store = new HashPackStore()
    store.appendChunkBuffer(encodeHashPack(all, 8, { tileGrid: 3 }))
    const matcher = createMatcher(store)

    const query = hexToHash(cards[200].phash_hex)
    const colorQuery = hexToHash(cards[200].phash_hex2)
    const fullQuery = hexToHash(cards[200].phash_full_hex)
    const tileQuery = new Uint32Array(9 * 8)
    cards[200].phash_tiles_hex.forEach((hex, t) => tileQuery.set(hexToHash(hex), t * 8))

    // Without tiles the twin ties the true card; with tiles the true card
    // must win with a clear margin.
    const withTiles = matcher.match(query, colorQuery, fullQuery, { tileQuery })
    expect(withTiles.best.id).toBe(cards[200].scryfall_id)
    expect(withTiles.second.id).toBe(twin.scryfall_id)
    expect(withTiles.second.distance - withTiles.best.distance).toBeGreaterThan(10)
  })

  it('tolerates fully corrupted tiles up to the drop budget (glare)', () => {
    const cards = makeCards(2400, { seed: 22, sets: ['aaa'], tileGrid: 3 })
    const store = new HashPackStore()
    store.appendChunkBuffer(encodeHashPack(cards, 8, { tileGrid: 3 }))
    const matcher = createMatcher(store)

    const target = cards[300]
    const query = flipBits(hexToHash(target.phash_hex), 8, 300)
    const tileQuery = new Uint32Array(9 * 8)
    target.phash_tiles_hex.forEach((hex, t) => tileQuery.set(hexToHash(hex), t * 8))
    // Destroy two tiles completely (the 3×3 drop budget is floor(9/4) = 2).
    tileQuery.set(flipBits(hexToHash(target.phash_tiles_hex[0]), 128, 1), 0)
    tileQuery.set(flipBits(hexToHash(target.phash_tiles_hex[4]), 128, 2), 4 * 8)

    const result = matcher.match(query, null, null, { tileQuery })
    expect(result.best.id).toBe(target.scryfall_id)
    // Kept-tiles mean must ignore the corrupted tiles entirely.
    expect(result.best.distance).toBeLessThan(30)
  })

  it('produces the exact v7 distances when the pack has no tiles', () => {
    const { matcher } = buildMatcher()
    const query = flipBits(hexToHash(CARDS[42].phash_hex), 8, 42)
    const colorQuery = flipBits(hexToHash(CARDS[42].phash_hex2), 6, 43)
    const tileQuery = new Uint32Array(9 * 8).fill(0xFFFFFFFF)
    const withTileQuery = matcher.match(query, colorQuery, null, { tileQuery, broadFallbackOnWeak: true })
    const withoutTileQuery = matcher.match(query, colorQuery, null, { broadFallbackOnWeak: true })
    expect(withTileQuery.best.id).toBe(withoutTileQuery.best.id)
    expect(withTileQuery.best.distance).toBe(withoutTileQuery.best.distance)
  })

  it('stays correct after appending a chunk post-index-build', () => {
    const store = new HashPackStore()
    store.appendChunkBuffer(encodeHashPack(CARDS.slice(0, 2500), 6))
    const matcher = createMatcher(store)
    // Build the index, then append more cards.
    matcher.match(hexToHash(CARDS[0].phash_hex))
    store.appendChunkBuffer(encodeHashPack(CARDS.slice(2500), 6))
    matcher.invalidate()
    const query = flipBits(hexToHash(CARDS[2900].phash_hex), 10, 2900)
    expect(matcher.match(query).best.id).toBe(CARDS[2900].scryfall_id)
  })
})

it('tries the foil variant when the initial gap is large but distance exceeds the acceptance ceiling', () => {
  const { matcher } = buildMatcher(CARDS.slice(0, 1))
  const foil = hexToHash(CARDS[0].phash_hex)
  const queries = [{ hash: flipBits(foil, 99), label: 'standard' }, { hash: foil, label: 'foil' }]
  expect(matcher.matchAll(queries).best.distance).toBe(99)
  const recovered = matcher.matchAll(queries, null, null, { variantExitDistance: 93 })
  expect(recovered.bestLabel).toBe('foil')
  expect(recovered.best.distance).toBe(0)
})
