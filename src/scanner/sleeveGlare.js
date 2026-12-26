import { computeHashFromGray } from './hashCore.js'

// The usual 92nd-percentile cap has no effect once a broad reflection
// saturates the top 8%. Suppress the sharp edges of a blown-out band for
// one fallback query. This cannot recover details hidden under the glare.
export function sleeveHash(gray) {
  let clipped = 0
  for (const v of gray) if (v >= 245) clipped++
  if (clipped < 30 || clipped > 320) return null

  const out = gray.slice()
  let repaired = 0, abrupt = 0, boundaries = 0
  for (let i = 0; i < gray.length; i++) {
    if (gray[i] < 245) continue
    const x = i % 32, y = i >> 5
    for (const offset of [-32, 32, -1, 1]) {
      if ((offset === -1 && x === 0) || (offset === 1 && x === 31)) continue
      const neighbor = gray[i + offset]
      if (neighbor < 245) {
        boundaries++
        if (neighbor < 185) abrupt++
      }
    }
    let bestSpan = 14
    // Interpolate across the shorter axis, only with intact samples on
    // both sides. Avoid extending the fill through a border or wide patch.
    for (const stride of [1, 32]) {
      const pos = stride === 1 ? x : y
      let left = 1, right = 1
      while (left <= pos && gray[i - left * stride] >= 225) left++
      while (right < 32 - pos && gray[i + right * stride] >= 225) right++
      const span = left + right
      if (left > pos || right >= 32 - pos || span >= bestSpan) continue
      out[i] = Math.round((gray[i - left * stride] * right + gray[i + right * stride] * left) / span)
      bestSpan = span
    }
    if (bestSpan < 14) repaired++
  }
  // Smooth highlights retain useful structure. Interpolating their centre
  // introduces a false edge, so only try this on sharply clipped streaks.
  if (!boundaries || abrupt < boundaries * .75 || repaired < clipped * .6) return null
  return computeHashFromGray(out)
}
