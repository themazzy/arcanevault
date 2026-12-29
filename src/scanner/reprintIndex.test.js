import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { encodeReprints, recordIllustration } from '../../scripts/lib/scanner-reprints.mjs'
import { decideDual } from './collectorMatch.js'
import { HashPackStore } from './hashPack.js'
import { createReprintIndex } from './reprintIndex.js'

it('respects set locks, release dates, ties, different illustrations and missing art IDs', () => {
  const groups = new Map()
  const cards = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, row) => {
    const card = { id, oracle_id: 'oracle', name: 'Test', illustration_id: ['art', 'art', 'art', 'art', 'other', null][row],
      released_at: ['2020', '2022', '2022', '2030', '2025', '2025'][row] + '-01-01' }
    recordIllustration(groups, { card, face: 0 })
    return { ...card, setCode: id, face: 0, packRow: row }
  })
  const store = { entries: () => cards, getCardPublic: i => cards[i] }
  const bytes = encodeReprints(groups, store)
  const newest = createReprintIndex(new Uint8Array(bytes).buffer, cards.length)
  const select = (i, sets) => newest(store, cards[i], sets, Date.parse('2026-01-01') / 86400000)
  expect(select(0).id).toBe('b')
  expect(select(2).id).toBe('c')
  expect(select(0, new Set(['a', 'c'])).id).toBe('c')
  expect(select(0, new Set(['a'])).id).toBe('a')
  expect(select(4).id).toBe('e')
  expect(select(5).id).toBe('f')
  expect(() => createReprintIndex(new Uint32Array([0x80000007, 1]).buffer, 6)).toThrow()
  // Rows a-d share one illustration; e and f have none to share.
  expect([0, 1, 2, 3, 4, 5].map(i => newest.hasReprints(store, cards[i]))).toEqual([true, true, true, true, false, false])
  // Not a row of this pack, or another card in that row: unknown, so a reading still runs.
  expect(newest.hasReprints(store, { ...cards[4], packRow: undefined })).toBe(true)
  expect(newest.hasReprints(store, { ...cards[4], id: 'zz' })).toBe(true)
})

it('uses the exact FRC illustrations for art-only hits and keeps confirmed older printings', () => {
  const dir = new URL('../../public/scanner/hashpack/', import.meta.url)
  const { chunks, reprints } = JSON.parse(readFileSync(new URL('manifest.json', dir)))
  const read = file => new Uint8Array(readFileSync(new URL(file, dir))).buffer
  const store = new HashPackStore()
  for (const { file } of chunks) store.appendChunkBuffer(read(file))
  const index = createReprintIndex(read(reprints.file), store.count)
  const newest = (art, sets) => index(store, art, sets, Date.parse('2026-12-27') / 86400000)
  const samples = new Map()
  for (let i = 0; i < store.count; i++) {
    if (!['Talisman of Progress', 'Talisman of Indulgence', 'Prairie Stream'].includes(store.rowName(i))) continue
    const card = store.getCardPublic(i, 66)
    samples.set(card.setCode + '/' + card.collNum, { ...card, packRow: i })
  }
  for (const [source, number] of [['mkc/243', '64'], ['mrd/255', '63'], ['mkc/281', '79']]) {
    const art = samples.get(source)
    const current = samples.get('frc/' + number)
    const read = { card: current, frameId: 1, score: .995 }
    expect(decideDual(art, [], null, newest).match.id).toBe(current.id)
    expect(decideDual(art, [read], null, newest).match.id).toBe(current.id)
    // A weak reading of the same default printing picks what no reading
    // would have picked; it must not turn an accepted artwork into a miss.
    expect(decideDual(art, [{ ...read, score: .004 }], null, newest)).toMatchObject({ match: { id: current.id }, reason: 'newest same art' })
    expect(decideDual(art, [{ ...read, card: samples.get('mkc/' + (number === '64' ? '281' : '243')), score: .004 }], null, newest).match).toBeNull()
    expect(decideDual(null, [read], null, newest).match).toBeNull()
    expect(decideDual(art, [{ ...read, card: art }], null, newest).match).toBe(art)
    expect(decideDual(art, [], new Set([art.setCode]), newest).match).toBe(art)
    expect(decideDual(current, [1, 2].map(frameId => ({ ...read, card: art, frameId })), null, newest).match).toBe(art)
  }
})
