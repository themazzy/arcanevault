import { it, expect } from 'vitest'
import { sleeveHash } from './sleeveGlare.js'
import { computeHashFromGray, hammingDistance } from './hashCore.js'
import { computeAllHashes } from './ScannerEngine.js'

const clean = Uint8Array.from({ length: 1024 }, (_, i) => 30 + ((i >> 5) * 23) % 120)
const clipped = clean.map((v, i) => i % 32 >= 12 && i % 32 < 17 ? 255 : v)

it('suppresses an abrupt stripe where the pixels on either side agree', () => {
  const reference = computeHashFromGray(clean)
  expect(hammingDistance(reference, computeHashFromGray(clipped))).toBeGreaterThan(0)
  expect(sleeveHash(clipped)).toEqual(reference)
})

it('leaves clean art, soft reflections and widespread clipping alone', () => {
  const soft = clipped.map((v, i) => [11, 17].includes(i % 32) ? 215 : v)
  expect(sleeveHash(clean)).toBeNull()
  expect(sleeveHash(soft)).toBeNull()
  expect(sleeveHash(new Uint8Array(1024).fill(255))).toBeNull()
})

it('only adds a fallback query for the experiments and preserves the primary hash', () => {
  const data = new Uint8ClampedArray(4096)
  clipped.forEach((v, i) => data.set([v, v, v, 255], i * 4))
  const art = { data, width: 32, height: 32 }
  const original = computeAllHashes(art)
  const experimental = computeAllHashes(art, { sleeve: true })
  expect(original.sleeveHash).toBeNull()
  expect(experimental.sleeveHash).toHaveLength(8)
  expect(experimental.hash).toEqual(original.hash)
})
