import { expect, it, vi } from 'vitest'
import { encodeHashPack } from './hashPack'
import { databaseService } from './DatabaseService'
import { loadChunkBuffer, loadManifest } from './packLoader'

vi.mock('./packLoader', () => ({
  loadManifest: vi.fn(), loadChunkBuffer: vi.fn(), prunePackChunks: vi.fn(), MANIFEST_META_KEY: 'test',
}))
vi.mock('../lib/db', () => ({ getMeta: async () => 1 }))

it('retries a missing set on reopen even when more than 98% of the catalog loaded', async () => {
  const card = {
    scryfall_id: 'cfc54011-647e-4428-bcdb-59400e1da49d',
    name: 'Fatehold Charm', set_code: 'fra', collector_number: '132',
    phash_hex: '0'.repeat(64), phash_hex2: '0'.repeat(64), phash_full_hex: '0'.repeat(64),
  }
  const base = encodeHashPack(Array.from({ length: 100 }, (_, i) => ({
    ...card, set_code: 'abc', collector_number: String(i),
    scryfall_id: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'),
  })), 7)
  const update = encodeHashPack([card], 7)
  loadManifest.mockResolvedValue({ manifest: {
    hashVersion: 7, chunks: [{ file: 'new', count: 1 }, { file: 'base', count: 100 }],
  } })
  loadChunkBuffer.mockRejectedValueOnce(new Error('offline'))
    .mockImplementation(async c => ({ buf: c.file === 'new' ? update : base }))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await databaseService.init()
    await databaseService.waitUntilFullyLoaded()
    expect(databaseService.cardCount).toBe(100)
    expect(databaseService.isFullyLoaded).toBe(false)
    await databaseService.init()
    await databaseService.waitUntilFullyLoaded()
    expect(databaseService.cardCount).toBe(101)
    expect(databaseService.lookupCollector({ set: 'fra', number: '132' }).card.name).toBe('Fatehold Charm')
    await databaseService.init()
    expect(loadManifest).toHaveBeenCalledTimes(2)
  } finally {
    warn.mockRestore()
  }
})
