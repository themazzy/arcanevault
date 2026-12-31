export const scannerModes = { auto: 'Automatic', original: 'Original', hybrid: 'Hybrid', learned: 'Learned', dual: 'Dual AI', camerax: 'CameraX + Dual AI' }

// Every account gets the best engine the device can run, with no choice shown:
// CameraX + Dual AI in an Android app whose CameraX check passed, otherwise
// Dual AI (browser, installed PWA, older APKs), and Original only when neither
// collector reader can load. Simulator, 2,080 scans: CameraX + fallback 81%
// exact, Dual AI 73%, Original 56%, with Original adding the most wrong cards.
export function bestMode({ cameraX = false, reader = true } = {}) {
  if (!reader) return 'original'
  return cameraX ? 'camerax' : 'dual'
}

// The admin can still pin an engine to benchmark it. A pinned engine the
// device can't run steps down the same chain as Automatic.
export function activeMode({ admin = false, choice = null, cameraX = false, reader = true } = {}) {
  const best = bestMode({ cameraX, reader })
  if (!admin || !choice || choice === 'auto' || !Object.hasOwn(scannerModes, choice)) return best
  if (choice === 'camerax') return best
  if (choice === 'dual') return reader ? 'dual' : 'original'
  return choice
}

export function sameArtwork(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return false
  let change = 0
  for (let i = 0; i < a.length; i++) change += Math.abs(a[i] - b[i])
  return change / a.length < 24
}

// Continue checking for a low-contrast card after a long empty-table period.
export function quickProbe(misses) {
  return misses === 0 || (misses > 6 && misses % 4 !== 0)
}

// A stale or moving frame can belong to a different card. After a short
// wait, prefer the latest frame even if the device cannot sustain video rate.
export function chooseCapture(previous, current, stable, since) {
  if (previous && stable && current.captured - previous.captured <= 350 &&
      sameArtwork(previous.thumb, current.thumb)) {
    // Android retains four native crops but only one JS fallback frame.
    // A second hold overwrote the first, even if the first was sharper.
    if (previous.held && current.held) return current
    return previous.quality > current.quality ? previous : current
  }
  return current.captured - since >= 300 ? current : null
}

// An isolated, low-detail contour can be a patch of tabletop. Wait for a
// second consistent sighting, without penalizing glare or rejecting dark cards.
export function needsConfirmation(detection, previousThumb, stable) {
  return detection.method === 'contour' && detection.quality < 8 && detection.clipped === 0 &&
    !(stable && sameArtwork(previousThumb, detection.thumb))
}
