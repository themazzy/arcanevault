import { describe, it, expect } from 'vitest'
import { inspectFrame } from './experimentalDetection.js'
import { activeMode, quickProbe, sameArtwork, chooseCapture, needsConfirmation } from './scannerModes.js'
import { visionClient } from './visionClient.js'

function frame(bg, rim, glare, shift = 0) {
  const width = 192, height = 256
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const inset = Math.min(x - shift - 41, 150 + shift - x, y - 51, 204 - y)
    let v = inset < 0 ? bg : inset < 6 ? rim : 140 + (x * y % 60)
    if (glare && Math.abs(x - .3*y - 65) < 9) v = 255
    data.fill(v, (y*width+x)*4, (y*width+x)*4+3)
  }
  return { width, height, data }
}

describe('scanner experiments', () => {
  it('defers isolated table-like contours but accepts consistent dark artwork and glare', () => {
    const weak = { method: 'contour', thumb: [80, 90], quality: 6, clipped: 0 }
    expect(needsConfirmation(weak, null, false)).toBe(true)
    expect(needsConfirmation(weak, [83, 91], false)).toBe(true)
    expect(needsConfirmation(weak, [140, 180], true)).toBe(true)
    expect(needsConfirmation(weak, [83, 91], true)).toBe(false)
    expect(needsConfirmation({ ...weak, clipped: 4 }, null, false)).toBe(false)
    expect(needsConfirmation({ ...weak, method: 'model' }, null, false)).toBe(false)
    for (const quality of [8, 10, 15]) {
      expect(needsConfirmation({ ...weak, quality }, null, false)).toBe(false)
    }
  })

  it('only honors a known selection for the confirmed active admin', () => {
    const choice = { owner: 'a', mode: 'learned' }
    expect(activeMode('a', 'a', choice)).toBe('learned')
    expect(activeMode('a', null, choice)).toBe('original')
    expect(activeMode('b', 'a', choice)).toBe('original')
    expect(activeMode('b', 'b', choice)).toBe('original')
    expect(activeMode('a', 'a', { ...choice, mode: 'constructor' })).toBe('original')
    expect(activeMode(null, null, null)).toBe('original')
  })

  it('still tries full detection after many empty probes', () => {
    expect(quickProbe(0)).toBe(true)
    expect(quickProbe(1)).toBe(false)
    for (let misses = 7; misses < 100; misses++) {
      expect([0, 1, 2, 3].some(i => !quickProbe(misses + i))).toBe(true)
    }
  })

  for (const [mode, method] of [['hybrid', 'edges'], ['learned', 'model']]) {
    it(mode + ' fits a glare-interrupted border and tracks a shift', async () => {
      const first = await visionClient.inspect(frame(180, 24, true), { mode })
      expect(first.method).toBe(method)
      expect(first.corners[0].x).toBeCloseTo(41, -1)
      expect(first.corners[2].y).toBeCloseTo(204, -1)
      const second = inspectFrame(frame(40, 24, false, 6), { mode, previous: first.corners })
      expect(second.method).toBe(method)
      expect(second.corners[0].x).toBeCloseTo(47, -1)
      expect(Number.isFinite(second.quality)).toBe(true)
      expect(second.thumb).toHaveLength(80)
    })
    it(mode + ' does not reuse an old card on an empty frame', () => {
      const image = frame(180, 24, false)
      const { corners } = inspectFrame(image, { mode })
      image.data.fill(55)
      expect(inspectFrame(image, { previous: corners, mode }).corners).toBeNull()
    })
  }
  it('the trained detector can handle a light rim crossing a white reflection', () => {
    const result = inspectFrame(frame(95, 245, true), { mode: 'learned' })
    expect(result.method).toBe('model')
    expect(result.corners[0].x).toBeCloseTo(41, -1)
  })
  it('only picks the sharper previous frame while it is fresh, stable and the same artwork', () => {
    const first = { quality: 23, captured: 0, thumb: [50, 20] }
    const next = { quality: 10, captured: 50, thumb: [55, 22] }
    expect(chooseCapture(null, first, false, 0)).toBeNull()
    expect(chooseCapture(first, next, true, 0)).toBe(first)
    expect(chooseCapture(first, next, false, 0)).toBeNull()
    expect(chooseCapture(first, { ...next, thumb: [240, 240] }, true, 0)).toBeNull()
    const late = { ...next, captured: 450 }
    expect(chooseCapture(first, late, true, 0)).toBe(late)
  })
  it('compares appearance even when the quad has not moved', () => {
    expect(sameArtwork([34, 128], [37, 135])).toBe(true)
    expect(sameArtwork([34, 128], [128, 34])).toBe(false)
    expect(sameArtwork(null, [1])).toBe(false)
  })
})

describe('admin diagnostics', () => {
  it('keeps both engines in the same copyable log and supports clearing it', async () => {
    const { pushScanLog, formatScanLog, clearScanLog } = await import('./scanLog.js')
    clearScanLog()
    pushScanLog('[scan] hybrid/video hit')
    pushScanLog('[probe] learned/snapshot miss')
    const copied = formatScanLog()
    expect(copied).toContain('# Build')
    expect(copied).toContain('[scan] hybrid/video hit')
    expect(copied).toContain('[probe] learned/snapshot miss')
    clearScanLog()
    expect(formatScanLog()).toBe('')
  })
})

it.each(['hybrid', 'learned'])('%s keeps the card outline as a reflection moves across a sleeve', mode => {
  let previous = null
  let tracked = 0
  for (let offset = -80; offset <= 80; offset += 5) {
    const image = frame(240, 24, false)
    for (let y = 51; y <= 204; y++) {
      for (let x = 41; x <= 150; x++) {
        const p = (y * image.width + x) * 4
        if (Math.abs(x - 96 - (y - 128) * .1 - offset) < 14) image.data.fill(255, p, p + 3)
      }
    }
    const result = inspectFrame(image, { mode, previous, quick: true })
    expect(result.corners).toHaveLength(4)
    for (const [i, corner] of result.corners.entries()) {
      const dx = corner.x - [41, 150, 150, 41][i]
      const dy = corner.y - [51, 51, 204, 204][i]
      expect(Math.hypot(dx, dy)).toBeLessThan(8)
    }
    if (result.method === 'tracked-glare') tracked++
    previous = result.corners
  }
  expect(tracked).toBeGreaterThan(0)
  const empty = frame(240, 24, false)
  empty.data.fill(255)
  expect(inspectFrame(empty, { mode, previous }).corners).toBeNull()
})
