import { it, expect, vi } from 'vitest'
import { createCameraX, cropCorners, fromBase64 } from './cameraX'
import { activeMode } from './scannerModes'

it('gives every account CameraX when the Android check passes and steps down when it does not', () => {
  expect(activeMode({ cameraX: true })).toBe('camerax')
  expect(activeMode({ cameraX: false })).toBe('dual')
  expect(activeMode({ cameraX: true, reader: false })).toBe('original')
  expect(activeMode({ admin: true, choice: 'camerax', cameraX: true })).toBe('camerax')
  expect(activeMode({ admin: true, choice: 'camerax', cameraX: false })).toBe('dual')
  // A saved choice on a non-admin account is ignored.
  expect(activeMode({ choice: 'original', cameraX: true })).toBe('camerax')
})

it('transfers pixels only for a requested card and skips repeated native frame IDs', async () => {
  const base = { width: 256, height: 554, fps: 15, detect: 5, total: 14, sensor: '900x1948' }
  const corners = cropCorners(base)
  const probes = [{ ...base, id: 1 }, { id: 1 }, { ...base, id: 2, corners }]
  const invoke = vi.fn(async (method, opts) => method === 'probe' ? probes.shift() : { id: opts.id, value: 'jpeg' })
  const camera = createCameraX(invoke, async () => ({ width: 640, height: 896 }))
  const miss = await camera.next()
  expect(await miss.getFullImageData()).toBeNull()
  const frame = await camera.next()
  expect(invoke).toHaveBeenCalledTimes(3)
  expect(frame.detection.corners).toEqual(corners)
  const image = await frame.getFullImageData()
  expect(invoke).toHaveBeenLastCalledWith('card', { id: 2, read: true, deferStrip: true })
  expect(cropCorners(image)[2]).toEqual({ x: 640, y: 896 })
  await camera.stop()
  expect(await frame.getFullImageData()).toBeNull()
})

it('does not count an expired or substituted crop as a fresh collector vote', async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ id: 8, corners: [] })
    .mockRejectedValueOnce({ code: 'STALE' }).mockResolvedValueOnce({ id: 9, value: 'other' })
  const decode = vi.fn()
  const frame = await createCameraX(invoke, decode).next()
  expect(await frame.getFullImageData()).toBeNull()
  expect(await frame.getFullImageData()).toBeNull()
  expect(decode).not.toHaveBeenCalled()
})

it('passes on the native collector strip and its timings, and stays compatible with older APKs', async () => {
  const strip = new Uint8Array(480 * 192).fill(7)
  const encoded = btoa(String.fromCharCode(...strip.subarray(0, 3)))
  const base = { width: 256, height: 554, fps: 15, detect: 5, total: 14, copy: 3, warp: 4, sensor: '900x1948' }
  const corners = cropCorners(base)
  const replies = [{ ...base, id: 1, corners }, { id: 1, value: 'jpeg', strip: encoded, encode: 21, age: 30 },
    { ...base, id: 2, corners }, { id: 2, value: 'jpeg' }]
  const invoke = vi.fn(async () => replies.shift())
  const camera = createCameraX(invoke, async () => ({ width: 640, height: 896 }))
  const frame = await camera.next()
  expect(frame.detection.method).toContain('copy=3ms warp=4ms')
  const image = await frame.getFullImageData()
  expect([...image.nativeStrip]).toEqual([7, 7, 7])
  expect(image.nativeTiming).toMatch(/^card encode=21ms age=30ms call=\d+ms decode=\d+ms kb=0$/)
  const older = await (await camera.next()).getFullImageData()
  expect(older.nativeStrip).toBeUndefined()
})

it('rejects stale deferred pixels and does not start native OCR for a local reader', async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ id: 8, corners: [] })
    .mockResolvedValueOnce({ id: 8, value: 'jpeg', reading: true, stripDeferred: true })
    .mockResolvedValueOnce({ id: 9, strip: 'AQID' })
    .mockResolvedValueOnce({ id: 8, value: 'jpeg', strip: 'AQID' })
  const frame = await createCameraX(invoke, async () => ({})).next()
  const image = await frame.getFullImageData()
  expect(await image.requestStrip()).toBeNull()
  const local = await frame.getFullImageData(false)
  expect(invoke).toHaveBeenLastCalledWith('card', { id: 8, read: false, deferStrip: false })
  expect([...local.nativeStrip]).toEqual([1, 2, 3])
  expect(local.requestStrip).toBeUndefined()
})

it('decodes base64 bytes exactly', () => {
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 37) & 255)
  expect([...fromBase64(Buffer.from(bytes).toString('base64'))]).toEqual([...bytes])
})

it('collects the early Android read of the same frame and degrades on an older APK', async () => {
  const base = { width: 256, height: 554, fps: 15, detect: 5, total: 14, sensor: '900x1948' }
  const corners = cropCorners(base)
  const invoke = vi.fn(async (method, opts) => {
    if (method === 'probe') return { ...base, id: 3, corners }
    if (method === 'card') return { id: opts.id, value: 'jpeg', reading: true }
    if (method === 'collector') return { text: ' R 0044\nFRC • EN ', ms: 120 }
  })
  const camera = createCameraX(invoke, async () => ({ width: 640, height: 896 }))
  const image = await (await camera.next()).getFullImageData()
  const read = await image.earlyRead()
  expect(invoke).toHaveBeenLastCalledWith('collector', { id: 3 }, 1000)
  expect(read).toMatchObject({ status: 'read', text: 'R 0044\nFRC • EN', ml: 120 })

  invoke.mockImplementation(async (method, opts) => method === 'probe' ? { ...base, id: 4, corners } :
    method === 'card' ? { id: opts.id, value: 'jpeg' } : Promise.reject({ code: 'STALE' }))
  expect((await (await camera.next()).getFullImageData()).earlyRead).toBeUndefined()
  invoke.mockImplementation(async (method, opts) => method === 'probe' ? { ...base, id: 5, corners } :
    method === 'card' ? { id: opts.id, value: 'jpeg', reading: true } : Promise.reject({ code: 'STALE' }))
  const stale = await (await camera.next()).getFullImageData()
  expect((await stale.earlyRead()).status).toBe('error')
})
