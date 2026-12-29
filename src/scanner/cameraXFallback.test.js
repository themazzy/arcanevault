import { it, expect, vi } from 'vitest'
import { shouldTryJsFallback, locateWithJs, JS_FALLBACK_AFTER, JS_FALLBACK_EAGER, JS_FALLBACK_EVERY } from './cameraXFallback'
import { createCameraX } from './cameraX'
import { chooseCapture } from './scannerModes'

it('waits for a few native misses, then backs off on an empty table', () => {
  expect(shouldTryJsFallback({ nativeMisses: JS_FALLBACK_AFTER - 1, jsMisses: 0, jsActive: false })).toBe(false)
  expect(shouldTryJsFallback({ nativeMisses: JS_FALLBACK_AFTER, jsMisses: 0, jsActive: false })).toBe(true)
  expect(shouldTryJsFallback({ nativeMisses: 50, jsMisses: JS_FALLBACK_EAGER + 1, jsActive: false })).toBe(false)
  expect(shouldTryJsFallback({ nativeMisses: 48, jsMisses: JS_FALLBACK_EAGER, jsActive: false })).toBe(true)
  // While the JS finder holds the card, every native miss is retried.
  expect(shouldTryJsFallback({ nativeMisses: 1, jsMisses: 0, jsActive: true })).toBe(true)
})

it('keeps probing after a long empty-table streak even when skipped frames cannot increment jsMisses', () => {
  let jsMisses = 0
  const retries = []
  for (let nativeMisses = 1; nativeMisses <= 200; nativeMisses++) {
    if (!shouldTryJsFallback({ nativeMisses, jsMisses, jsActive: false })) continue
    if (jsMisses >= JS_FALLBACK_EAGER) retries.push(nativeMisses)
    jsMisses++
  }
  expect(retries.at(-1)).toBe(200)
  expect(retries.every((n, i) => !i || n - retries[i - 1] === JS_FALLBACK_EVERY)).toBe(true)
})

it('chooses a usable crop when a sharper fallback frame has been overwritten', () => {
  const first = { held: true, quality: 25, captured: 0, thumb: [10, 30, 50] }
  const second = { ...first, quality: 16, captured: 190 }
  expect(chooseCapture(first, second, true, 0)).toBe(second)
  expect(chooseCapture(first, second, false, 0)).toBeNull()
  const native = { ...first, held: false }
  expect(chooseCapture(native, second, true, 0)).toBe(native)
})

it('maps JS corners to the preview for tracking and cuts the crop at the held frame\'s own corners', async () => {
  const held = { id: 7, value: 'small', width: 360, height: 780, copy: 9 }
  const invoke = vi.fn(async (method, opts) => method === 'probe' ? { id: 7, width: 256, height: 555, sensor: '1080x2340' }
    : method === 'hold' ? held : { id: opts.id, value: 'crop' })
  const decode = vi.fn(async value => ({ width: value === 'small' ? 360 : 640, height: value === 'small' ? 780 : 896, value }))
  const frame = await createCameraX(invoke, decode).next()
  expect(await frame.getFullImageData()).toBeNull()
  const corners = [{ x: 36, y: 72 }, { x: 324, y: 72 }, { x: 324, y: 720 }, { x: 36, y: 720 }]
  const found = await locateWithJs(frame, async image => (expect(image.value).toBe('small'), { corners, method: 'learned' }))
  expect(found.detection.corners[1]).toEqual({ x: 324 * 256 / 360, y: 72 * 256 / 360 })
  expect(found.detection.method).toContain('js-fallback learned 360x780')
  const image = await found.getFullImageData()
  expect(invoke).toHaveBeenLastCalledWith('card', { id: 7, corners: [36, 72, 324, 72, 324, 720, 36, 720], read: true, deferStrip: true })
  expect(image.value).toBe('crop')
})

it('stops asking an APK that has no hold method, and skips a frame where native found the card', async () => {
  const unimplemented = Object.assign(new Error('not implemented'), { code: 'UNIMPLEMENTED' })
  const invoke = vi.fn(async method => {
    if (method === 'probe') return { id: invoke.mock.calls.length, width: 256, height: 555 }
    throw unimplemented
  })
  const camera = createCameraX(invoke, vi.fn())
  const inspect = vi.fn()
  expect(await locateWithJs(await camera.next(), inspect)).toBeNull()
  expect(await locateWithJs(await camera.next(), inspect)).toBeNull()
  expect(invoke.mock.calls.filter(([m]) => m === 'hold')).toHaveLength(1)
  expect(inspect).not.toHaveBeenCalled()

  const found = vi.fn(async method => method === 'probe' ? { id: 1, width: 256, height: 555 } : { id: 2, found: true })
  expect(await locateWithJs(await createCameraX(found, vi.fn()).next(), inspect)).toBeNull()
})
