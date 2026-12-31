import { describe, it, expect, vi } from 'vitest'
import { parseCollector, lookupCollector, decideDual, textShape, titleMatches } from './collectorMatch.js'
import { createLocalReader, readCollector } from './collectorReader.js'
import { collectorStrip, focusCollector, normalizeStrip } from './collectorStrip.js'
import { visionClient } from './visionClient.js'
import { encodeHashPack, HashPackStore } from './hashPack.js'
import { activeMode } from './scannerModes.js'

const art = { id: 'a', name: 'Test', setCode: 'aaa' }
const print = { id: 'b', name: 'Test', setCode: 'bbb' }
const hit = { card: print, score: .99, frameId: 1 }
const repeat = { ...hit, frameId: 2 }

describe('Dual AI', () => {
  it('is the default outside CameraX and needs a collector reader', () => {
    expect(activeMode()).toBe('dual')
    expect(activeMode({ reader: false })).toBe('original')
    expect(activeMode({ admin: true, choice: 'dual', reader: false })).toBe('original')
    expect(activeMode({ admin: true, choice: 'dual', cameraX: true })).toBe('dual')
  })

  it('isolates two lines of collector text and skips featureless crops', () => {
    const gray = new Uint8Array(480 * 192).fill(255)
    gray.fill(0, 0, 50 * 480)
    expect(focusCollector(gray)).toBeNull()
    for (const start of [70, 106]) {
      for (let y = start; y < start + 24; y++) {
        for (let x = 70; x < 460; x += 10) gray.fill(0, y * 480 + x, y * 480 + x + 5)
      }
    }
    const focused = focusCollector(gray)
    expect(focused.length).toBe(gray.length)
    expect(focused[80 * 480 + 70]).toBe(0)
    expect(focused[120 * 480 + 220]).toBe(0)
    expect(focused[120 * 480 + 330]).toBe(255)
    expect(gray[120 * 480 + 330]).toBe(0)
    expect(focused[10 * 480 + 70]).toBe(255)
  })

  it('parses modern, fractional and suffixed collector numbers without substituting digits', () => {
    expect(parseCollector('U 0132\nFRA + EN »% RoviNa Car')).toEqual({ set: 'fra', number: '132' })
    expect(parseCollector('R 0292\nDSK • EN')).toEqual({ set: 'dsk', number: '292' })
    expect(parseCollector('087/280 U\nM19 · DE')).toEqual({ set: 'm19', number: '87' })
    expect(parseCollector('MH3EN\nU 0010a')).toEqual({ set: 'mh3', number: '10a' })
    // A padded number's leading zero read as O is the one safe repair.
    expect(parseCollector('R O044\nFRC • EN Artist Name')).toEqual({ set: 'frc', number: '44' })
    expect(parseCollector('UO132\nFRA EN ARTIST NAME')).toEqual({ set: 'fra', number: '132' })
    expect(parseCollector('O87/280 U\nM19 · EN')).toEqual({ set: 'm19', number: '87' })
    for (const bad of ['DSK EN', 'R 0292', 'R 02S2 DSK EN', 'DSK EN 0292 0192', '0292 DSK EN M19 DE',
      'R 0O92 DSK EN', 'R GO292 DSK EN', 'R O0292O DSK EN']) {
      expect(parseCollector(bad)).toBeNull()
    }
  })

  it('logs only the masked layout of an unparsed reading', () => {
    expect(textShape('R 0292\nDSK • EN  Rovina Cai')).toBe('A 9999|AAA • AA AAAAAA AAA')
    expect(textShape('U O132, FRA » EN')).toBe('A A999? AAA ? AA')
    expect(textShape('')).toBe('')
    expect(textShape('9'.repeat(80))).toHaveLength(48)
  })

  it('checks both faces, rejects padded collisions and scores visual agreement', () => {
    const bank = new HashPackStore()
    const sample = {
      set_code: 'aaa', name: 'Example', collector_number: '5',
      scryfall_id: '00000000-0000-4000-8000-000000000001',
      phash_hex: '0'.repeat(64), phash_hex2: '0'.repeat(64), phash_full_hex: '0'.repeat(64),
    }
    const back = { ...sample, face: 1, phash_hex: 'f'.repeat(64), phash_hex2: 'f'.repeat(64), phash_full_hex: 'f'.repeat(64) }
    const key = parseCollector('C 0005 AAA EN')
    const one = new Uint32Array(8).fill(0xffffffff)
    const probe = { hash: one, colorHash: one, fullHash: one }
    bank.appendChunkBuffer(encodeHashPack([sample], 7))
    expect(lookupCollector(bank, key, probe).score).toBeLessThan(.1)
    bank.appendChunkBuffer(encodeHashPack([back], 7))
    expect(lookupCollector(bank, key, probe).score).toBeGreaterThan(.9)
    expect(lookupCollector(bank, key, null).score).toBe(0)
    const series = new HashPackStore()
    series.appendChunkBuffer(encodeHashPack([{ ...back, name: 'Shared // Shared' }], 7))
    expect(lookupCollector(series, key, probe).score).toBe(0)
    bank.appendChunkBuffer(encodeHashPack([{ ...sample, collector_number: '005',
      scryfall_id: '00000000-0000-4000-8000-000000000002' }], 7))
    expect(lookupCollector(bank, key, probe)).toBeNull()
  })

  it('keeps art alone, accepts agreement, refines an edition or rescues a miss', () => {
    expect(decideDual(art, []).match).toBe(art)
    expect(decideDual(print, [hit]).reason).toBe('agreement')
    expect(decideDual(art, [hit, repeat]).match).toBe(print)
    expect(decideDual(null, [hit, repeat]).reason).toBe('collector rescue')
  })

  it('requires an exact title and repeated collector reads to rescue obscured art', () => {
    const card = { ...print, name: "Sentinel's Eyes" }
    expect(titleMatches('Sentinel’s Eyes W', card)).toBe(true)
    expect(titleMatches('Sentinel’s Eyes of Light', card)).toBe(false)
    expect(titleMatches('Eyes', card)).toBe(false)
    expect(titleMatches('Test', print)).toBe(false)
    const first = { ...hit, score: 0, card }
    const second = { ...first, frameId: 2, titleConfirmed: true }
    expect(decideDual(null, [first, second]).reason).toBe('collector + title')
    expect(decideDual(null, [second, second]).match).toBeNull()
    expect(decideDual(art, [first, second]).match).toBeNull()
    expect(decideDual(null, [first, second], new Set(['aaa'])).match).toBeNull()
  })

  it('lets a supported reading of the art outweigh a misread the verifier rejects', () => {
    const other = { id: 'x', name: 'Other', setCode: 'ccc' }
    const misread = { card: other, score: 0, frameId: 3 }
    expect(decideDual(print, [misread, hit]).reason).toBe('agreement')
    // Without a supported reading of the art's card, any conflict abstains.
    expect(decideDual(print, [misread, { ...hit, score: .8 }]).match).toBeNull()
    expect(decideDual(print, [{ ...misread, score: .6 }, hit]).match).toBeNull()
    expect(decideDual(print, [misread]).match).toBeNull()
  })

  it('accepts an unsupported reading of the printing the art alone would pick', () => {
    const newest = () => print
    const weak = { ...hit, score: .02 }
    expect(decideDual(art, [weak], null, newest)).toEqual({ match: print, reason: 'newest same art' })
    expect(decideDual(art, [hit], null, newest).reason).toBe('same art agreement')
    // A weak reading of any other printing still waits for a fresh read.
    expect(decideDual(art, [weak], null, () => art).reason).toBe('unconfirmed collector')
    expect(decideDual(null, [weak], null, newest).match).toBeNull()
  })

  it('abstains on conflicts, set locks, weak evidence and duplicated frames', () => {
    expect(decideDual({ ...art, name: 'Other' }, [hit, repeat]).match).toBeNull()
    expect(decideDual(art, [hit, { ...repeat, card: art }]).match).toBeNull()
    expect(decideDual(null, [hit, repeat], new Set(['aaa'])).match).toBeNull()
    expect(decideDual(art, [], new Set(['bbb'])).match).toBeNull()
    expect(decideDual(null, [hit]).match).toBeNull()
    expect(decideDual(null, [hit, hit]).match).toBeNull()
    expect(decideDual(null, [hit, { ...repeat, score: .2 }]).match).toBeNull()
  })

  it('rectifies only the lower left of the current frame and skips blank crops', async () => {
    const data = new Uint8ClampedArray(500 * 700 * 4)
    const frame = { data, width: 500, height: 700 }
    const quad = [{ x: 0, y: 0 }, { x: 500, y: 0 }, { x: 500, y: 700 }, { x: 0, y: 700 }]
    data.fill(255, 0, 500 * 600 * 4)
    expect(collectorStrip(frame, quad)).toBeNull()
    for (let y = 650; y < 662; y++) data.fill(255, 4 * (500 * y + 20), 4 * (500 * y + 120))
    data.fill(0, 4 * 500 * 40, 4 * 500 * 55)
    const { ok, strip, title } = await visionClient.loadWarped(frame, quad, true, true)
    expect(title).toHaveLength(480 * 192)
    expect(title[0]).toBe(255)
    expect(title[96 * 480 + 250]).toBe(0)
    expect(ok).toBe(true)
    expect(strip).toHaveLength(480 * 192)
    expect(strip[80]).toBe(255)
    expect(strip[64 * 480 + 80]).toBe(0)
    expect((await visionClient.loadWarped(frame, quad)).strip).toBeNull()
  })

  it('normalizes a native strip like a projected one and rejects flat or missized strips', () => {
    expect(normalizeStrip(new Uint8Array(480 * 192).fill(128))).toBeNull()
    expect(normalizeStrip(new Uint8Array(10))).toBeNull()
    expect(normalizeStrip(undefined)).toBeNull()
    const gray = new Uint8Array(480 * 192).fill(200)
    gray.fill(40, 0, 480 * 20)
    const out = normalizeStrip(gray)
    expect(out[0]).toBe(0)
    expect(out[480 * 100]).toBe(255)
  })

  it('drops a timed out local result and blocks overlapping jobs', async () => {
    const workers = []
    vi.stubGlobal('Worker', class {
      constructor() { workers.push(this) }
      postMessage = vi.fn()
      terminate = vi.fn()
    })
    const reader = createLocalReader()
    const gray = new Uint8Array(480 * 192)
    const idOf = call => workers[0].postMessage.mock.calls[call][0].id
    try {
      const first = reader.readGray(gray, 5)
      expect((await reader.readGray(gray)).status).toBe('busy')
      expect((await first).status).toBe('timeout')
      // A timeout keeps the loaded engine. The late job still holds it.
      expect(workers[0].terminate).not.toHaveBeenCalled()
      expect((await reader.readGray(gray)).status).toBe('busy')
      workers[0].onmessage({ data: { id: idOf(0), text: 'stale' } })
      const second = reader.readGray(gray)
      expect(workers).toHaveLength(1)
      workers[0].onmessage({ data: { id: idOf(0), text: 'stale' } })
      workers[0].onmessage({ data: { id: idOf(1), text: 'U 0132 FRA EN' } })
      expect((await second).text).toBe('U 0132 FRA EN')
    } finally {
      reader.close()
      vi.unstubAllGlobals()
    }
  })

  it('replaces a local reader that has hung or failed', async () => {
    const workers = []
    vi.stubGlobal('Worker', class {
      constructor() { workers.push(this) }
      postMessage = vi.fn()
      terminate = vi.fn()
    })
    const clock = vi.spyOn(performance, 'now')
    const reader = createLocalReader()
    const gray = new Uint8Array(480 * 192)
    try {
      clock.mockReturnValue(0)
      const hung = reader.readGray(gray, 5)
      expect((await hung).status).toBe('timeout')
      clock.mockReturnValue(16000)
      const next = reader.readGray(gray)
      expect(workers[0].terminate).toHaveBeenCalledOnce()
      expect(workers).toHaveLength(2)
      workers[1].onmessage({ data: { id: workers[1].postMessage.mock.calls[0][0].id, error: true } })
      expect((await next).status).toBe('error')
      expect(workers[1].terminate).toHaveBeenCalledOnce()
    } finally {
      clock.mockRestore()
      reader.close()
      vi.unstubAllGlobals()
    }
  })

  it('bounds native OCR latency and never turns a late result into another scan', async () => {
    const strip = new Uint8Array(480 * 192)
    const read = vi.fn(async () => ({ text: 'R 0292 DSK EN' }))
    expect((await readCollector(strip, { read })).status).toBe('read')
    expect(read.mock.calls[0][0].gray).toHaveLength(122880)
    expect((await readCollector(strip, { read: () => new Promise(() => {}) }, 5)).status).toBe('timeout')
    expect((await readCollector(strip, { read: vi.fn().mockRejectedValue({ code: 'BUSY' }) })).status).toBe('busy')
  })
})
