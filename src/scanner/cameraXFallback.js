// CameraX's fallback edge finder. When the native finder (CardEdges.java)
// sees no card, the APK keeps the next frame at full resolution and hands
// over a small upright copy; Dual AI's JS finder looks at that copy, and the
// crop is then cut from the full frame at the corners it found. Measured on
// the simulator, this took dark-playmat scans from 39% to 71% exact.

// Start after a few native misses (a card can drop out for a frame or two),
// keep going while the JS finder holds the card, and back off on an empty
// table so it doesn't run a JS detection on every frame indefinitely.
export const JS_FALLBACK_AFTER = 4
export const JS_FALLBACK_EAGER = 12
export const JS_FALLBACK_EVERY = 8

export function shouldTryJsFallback({ nativeMisses, jsMisses, jsActive }) {
  if (jsActive) return true
  if (nativeMisses < JS_FALLBACK_AFTER) return false
  // Only nativeMisses advances on a skipped probe. Scheduling on jsMisses
  // would strand the fallback forever after the last eager attempt.
  return jsMisses < JS_FALLBACK_EAGER || nativeMisses % JS_FALLBACK_EVERY === 0
}

// Returns null when the APK can't hold a frame (or native found the card in
// the held frame after all), { detection: null } on a JS miss, and otherwise
// a detection in the native preview's coordinates plus the crop accessor.
export async function locateWithJs(frame, inspect) {
  const held = await frame?.hold?.()
  if (!held) return null
  const t0 = performance.now()
  const found = await inspect(held.image)
  const ms = Math.round(performance.now() - t0)
  if (!found?.corners) return { detection: null, ms }
  const k = frame.sw / held.width
  return {
    ms,
    frameId: held.frameId,
    detection: {
      ...found,
      corners: found.corners.map(p => ({ x: p.x * k, y: p.y * k })),
      method: `js-fallback ${found.method ?? ''} ${held.width}x${held.height} copy=${held.copy ?? '?'}ms js=${ms}ms`.replace(/\s+/g, ' '),
    },
    getFullImageData: read => held.getFullImageData(found.corners, read),
  }
}
