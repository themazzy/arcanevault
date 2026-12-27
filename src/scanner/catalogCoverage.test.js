import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { planScannerUpdate, scannerCoverage } from '../../scripts/lib/scanner-coverage.mjs'
import { HashPackStore } from './hashPack.js'
import { lookupCollector, parseCollector } from './collectorMatch.js'

const fixture = (n, set, options = {}) => ({
  id: '00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
  set, image_uris: { normal: 'front' }, ...options,
})
const key = (card, face = 0) => card.id + '|' + face

it('finds absent sets and missing faces even when a set already has entries', async () => {
  const present = fixture(1, 'frc')
  const absent = fixture(2, 'frc')
  const twoFaces = fixture(3, 'art', {
    image_uris: undefined,
    card_faces: [{ image_uris: { normal: 'a' } }, { image_uris: { normal: 'b' } }],
  })
  const newSet = fixture(4, 'new')
  const have = new Set([key(present), key(twoFaces)])
  const plan = await planScannerUpdate([present, absent, twoFaces, newSet], have)
  expect(plan.tasks.map(t => t.imageUri)).toEqual(['front', 'b', 'front'])
  expect(scannerCoverage(plan, have)).toMatchObject({ total: 5, missing: 3 })
  have.add(key(absent)).add(key(twoFaces, 1))
  const partial = scannerCoverage(plan, have)
  expect(partial.missing).toBe(1)
  expect(partial.report).toContain('| new | 1 | 0 | 0 | 1 | 0 |')
  expect(partial.report).toContain('| art | 2 | 1 | 2 | 0 | 0 |')
  have.add(key(newSet))
  expect(scannerCoverage(plan, have).missing).toBe(0)
})

it('keeps unavailable artwork separate from downloadable gaps and excludes digital cards', async () => {
  const legacy = fixture(1, 'old', { image_status: 'placeholder' })
  const have = new Set([key(legacy)])
  const plan = await planScannerUpdate([
    legacy, fixture(2, 'old', { image_status: 'missing' }),
    fixture(3, 'old', { image_uris: undefined }), fixture(4, 'web', { digital: true }),
  ], have)
  expect(plan.tasks).toEqual([])
  expect(plan.sets.has('web')).toBe(false)
  expect(scannerCoverage(plan, have)).toMatchObject({ total: 0, missing: 0, unavailable: 2 })
  await expect(planScannerUpdate([], have)).rejects.toThrow('Empty physical catalog')
})

it('flags renumbered cards even when every face is present', async () => {
  const card = fixture(1, 'amkm', { name: 'Aurelia', collector_number: '46' })
  const have = new Set([key(card)])
  const current = { name: card.name, setCode: card.set, collNum: '41' }
  const plan = await planScannerUpdate([card], have, () => current)
  expect(plan.tasks).toEqual([])
  expect(scannerCoverage(plan, have)).toMatchObject({ missing: 0, stale: 1 })
  expect(scannerCoverage(plan, have).report).toContain('| amkm | 1 | 1 | 1 | 0 | 0 | 1 |')
})

it('resolves both Venser printings and Fatehold Charm in the shipped catalog', () => {
  const dir = new URL('../../public/scanner/hashpack/', import.meta.url)
  const { chunks } = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'))
  const store = new HashPackStore()
  for (const { file } of chunks) {
    store.appendChunkBuffer(new Uint8Array(readFileSync(new URL(file, dir))).buffer)
  }
  const lookup = text => lookupCollector(store, parseCollector(text), null)?.card
  expect(lookup('R 0009 FRC • EN')).toMatchObject({
    id: '0de6353b-5c19-40f7-951a-2b600db21846', name: 'Venser, Fervent Forger', collNum: '9',
  })
  expect(lookup('R 0094 FRC • EN')).toMatchObject({
    id: '78f81f7d-6c79-4912-a830-43479321a900', name: 'Venser, Fervent Forger', collNum: '94',
  })
  expect(lookup('U 0132 FRA • EN')?.name).toBe('Fatehold Charm')
  expect(lookup('041 AMKM • EN')?.name).toBe('Clue // Clue')
  expect(lookup('046 AMKM • EN')?.name).toContain('Aurelia, the Law Above')
})
