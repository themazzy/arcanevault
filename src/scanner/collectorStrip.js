import { perspectiveTransform, rgbaToGrayU8, warpPerspectiveRGBA } from './visionCore.js'

function project(frame, corners, left, top, right, bottom, height) {
  const H = perspectiveTransform([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], corners)
  if (!H) return null
  function map(x, y) {
    const z = H[6] * x + H[7] * y + H[8]
    return { x: (H[0] * x + H[1] * y + H[2]) / z, y: (H[3] * x + H[4] * y + H[5]) / z }
  }
  const quad = [map(left, top), map(right, top), map(right, bottom), map(left, bottom)]
  const rgba = warpPerspectiveRGBA(frame.data, frame.width, frame.height, quad, 480, height)
  return rgba ? rgbaToGrayU8(rgba, 480, height) : null
}

// Project the collector area directly from the camera pixels, before the
// 500x700 artwork warp discards small text. Width/height match the APK.
export function collectorStrip(frame, corners) {
  const gray = project(frame, corners, .012, .903, .344, .998, 192)
  return gray && normalizeStrip(gray)
}

// Also used for the strip CameraX cuts natively from the full analysis frame.
// Returns null for a featureless strip. Rewrites `gray` in place.
export function normalizeStrip(gray) {
  if (gray?.length !== 480 * 192) return null
  // Stretch the black border and small pale lettering to dark-on-light
  // text for ML Kit. Leave light-background strips in normal polarity.
  const hist = new Uint32Array(256)
  for (const v of gray) hist[v]++
  function percentile(q) {
    let count = 0
    for (let i = 0; i < 256; i++) {
      count += hist[i]
      if (count >= gray.length * q) return i
    }
    return 255
  }
  const lo = percentile(.04), hi = percentile(.985)
  if (hi - lo < 24) return null
  const invert = percentile(.5) < 128
  for (let i = 0; i < gray.length; i++) {
    const value = (gray[i] - lo) * 255 / (hi - lo)
    gray[i] = Math.round(Math.max(0, Math.min(255, invert ? 255 - value : value)))
  }
  return gray
}

// A second, independent text check for repeated reads where the artwork
// is obscured. Keep the title's aspect ratio and pad to the same bridge size.
export function titleStrip(frame, corners) {
  const gray = project(frame, corners, .04, .025, .95, .105, 60)
  if (!gray) return null
  const out = new Uint8Array(480 * 192).fill(255)
  out.set(gray, 480 * 66)
  return out
}

// A second view for unreadable collector text. Find the two rows of small
// letters by their horizontal contrast, ignoring long solid border edges.
// Keep the original bridge dimensions and mask the adjacent artist credit.
export function focusCollector(gray) {
  const width = 480
  const energy = new Float32Array(192)
  for (let y = 0; y < energy.length; y++) {
    for (let x = 35; x < 252; x++) {
      const i = y * width + x
      energy[y] += Math.max(0, Math.abs(gray[i] - gray[i - 4]) - 20)
    }
  }
  let center = 0, best = 0
  for (let y = 32; y < 160; y++) {
    let top = 0, bottom = 0
    for (let k = 7; k <= 29; k++) {
      top += energy[y - k]
      bottom += energy[y + k]
    }
    const score = Math.min(top, bottom) + (top + bottom) / 4
    if (score > best) { best = score; center = y }
  }
  if (best < 20000) return null
  let left = 20
  for (; left < 145; left++) {
    let ink = 0
    for (let y = center + 6; y < center + 30; y++) {
      if (gray[y * width + left] < 145) ink++
    }
    if (ink >= 5) break
  }
  const out = new Uint8Array(gray.length).fill(255)
  for (let y = Math.max(0, center - 37); y < Math.min(192, center + 37); y++) {
    const start = y * width + left - 12
    out.set(gray.subarray(start, start + 192), start)
  }
  return out
}
