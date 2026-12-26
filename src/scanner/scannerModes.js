export const scannerModes = { original: 'Original', hybrid: 'Hybrid', learned: 'Learned', dual: 'Dual AI' }

export function activeMode(userId, adminId, selection, canRead = false) {
  if (!userId || userId !== adminId || selection?.owner !== userId) return 'original'
  if (selection.mode === 'dual' && !canRead) return 'original'
  return Object.hasOwn(scannerModes, selection.mode) ? selection.mode : 'original'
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
    return previous.quality > current.quality ? previous : current
  }
  return current.captured - since >= 300 ? current : null
}

// Choose once on entry. The detector can change mid-session, but releasing
// one Android camera owner and immediately opening another is unsafe.
export function initialCamera(native, userId, storedMode) {
  if (!native) return 'video'
  if (userId && (storedMode === 'hybrid' || storedMode === 'learned' || storedMode === 'dual')) return 'pending'
  return 'snapshot'
}

export function resolveCamera(current, approved) {
  return current === 'pending' ? (approved ? 'video' : 'snapshot') : current
}
