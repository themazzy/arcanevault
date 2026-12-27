import { it, expect, vi } from 'vitest'
import { createCameraX, cropCorners } from './cameraX'
import { activeMode } from './scannerModes'

it('requires both the active admin and a compatible Android camera', () => {
  const saved = { mode: 'camerax', owner: 'a' }
  expect(activeMode('a', 'a', saved, true, true)).toBe('camerax')
  expect(activeMode('a', 'a', saved, true, false)).toBe('original')
  expect(activeMode('b', 'b', saved, true, true)).toBe('original')
  expect(activeMode('a', null, saved, true, true)).toBe('original')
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
  expect(invoke).toHaveBeenLastCalledWith('card', { id: 2 })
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
