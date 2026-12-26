import { detectCardCorners } from './ScannerEngine.js'
import model from './edgeModel.js'

// Nine luminance samples across the border, from table to card. The tiny MLP
// distinguishes a rim from texture, shadows and interior text edges.
function rimScore(gray, index, stride) {
  let logit = model.bias
  for (const unit of model.units) {
    let v = unit[9]
    for (let k = 0; k < 9; k++) v += gray[index + (k - 4) * stride] * unit[k]
    logit += Math.max(0, v) * unit[10]
  }
  return 1 / (1 + Math.exp(-logit))
}

// Fit lines independently. Each scan line casts a bounded vote, so a streak
// of light or a finger crossing a few rows cannot dominate the fit.
function findSide(gray, w, h, cx, cy, span, vertical, sign, learned) {
  const pitch = vertical ? 1 : w
  const center = vertical ? cx : cy
  const limit = vertical ? w : h
  const radius = Math.round(span * (vertical ? .43 : .31))
  const step = -2 * sign * pitch
  const rows = []
  for (let i = -10; i <= 10; i++) {
    const u = Math.round(radius * i / 10)
    const row = (vertical ? cy : cx) + u
    if (row < 0 || row >= (vertical ? h : w)) continue
    const base = vertical ? row * w : row
    const scores = new Float32Array(limit)
    for (let v = 8; v < limit - 8; v++) {
      if ((v - center) * sign < span * .09) continue
      const p = base + v * pitch
      // A sharp transition out of a clipped reflection can outvote the
      // actual border. In Hybrid, require a bright exterior to extend
      // beyond the immediate edge. Learned scores the wider profile itself.
      const outer = gray[p - step], inner = gray[p + step]
      const delta = outer - inner
      if (learned) {
        if (Math.abs(delta) >= 5) scores[v] = rimScore(gray, p, step)
      } else if (inner < 245 && !(outer >= 245 && gray[p - step * 3] < 235)) {
        // A black mat can be darker than the black rim itself.
        const contrast = inner < 55 && outer < 32 ? Math.abs(delta) : delta
        scores[v] = Math.min(1, Math.max(0, (contrast - 4) / 9))
      }
    }
    rows.push({ u, scores })
  }
  let best = null
  const extent = vertical ? span : span * 1.4
  for (let d = Math.round(extent * .23); d <= extent * .72; d++) {
    const at = center + sign * d
    if (at < 8 || at >= limit - 8) break
    for (let k = -18; k <= 18; k++) {
      const slope = k / 50
      let votes = 0
      for (const { u, scores } of rows) votes += scores[at + Math.round(slope * u)] || 0
      const support = votes / 21
      const score = support + .26 * d / extent
      if (support >= .58 && (!best || score > best.score)) best = { d: sign * d, slope, score, support }
    }
  }
  return best
}

function intersection(x, y, cx, cy) {
  const dx = (x.d + x.slope * y.d) / (1 - x.slope * y.slope)
  return { x: cx + dx, y: cy + y.d + dx * y.slope }
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)

function fit(gray, w, h, previous, learned) {
  const cx = Math.round(previous ? previous.reduce((s, p) => s + p.x / 4, 0) : w / 2)
  const cy = Math.round(previous ? previous.reduce((s, p) => s + p.y / 4, 0) : h / 2)
  const span = previous ? distance(previous[0], previous[1]) : Math.min(w, h / 1.4) * .68
  const sides = []
  for (const [vertical, sign] of [[true, -1], [true, 1], [false, -1], [false, 1]]) {
    const side = findSide(gray, w, h, cx, cy, span, vertical, sign, learned)
    if (!side) return null
    sides.push(side)
  }
  const [l, r, t, b] = sides
  const corners = [intersection(l, t, cx, cy), intersection(r, t, cx, cy), intersection(r, b, cx, cy), intersection(l, b, cx, cy)]
  if (corners.some(p => p.x < 0 || p.y < 0 || p.x >= w || p.y >= h)) return null
  const [top, right, bottom, left] = corners.map((p, i) => distance(p, corners[(i + 1) % 4]))
  const ratio = (top + bottom) / (left + right)
  if (ratio < .61 || ratio > .81 || Math.abs(l.slope - r.slope) > .27 ||
      Math.abs(t.slope - b.slope) > .27 || Math.abs(l.slope + r.slope + t.slope + b.slope) > .48) return null
  return { corners, support: Math.min(...sides.map(s => s.support)) }
}

// If a moving highlight destroys one side, validate the prior outline
// against the CURRENT pixels. Never propagate a quad on geometry alone.
// Require three independent visible borders and actual clipping on the
// missing side. A blank frame or an ordinary card removal clears the lock.
function visibleSidesThroughGlare(gray, w, h, corners) {
  let supported = 0, glare = false
  for (let side = 0; side < 4; side++) {
    const a = corners[side], b = corners[(side + 1) % 4]
    const len = distance(a, b)
    if (len < 20) return 0
    const nx = (a.y - b.y) / len, ny = (b.x - a.x) / len
    let visible = 0, clipped = 0
    for (let j = 1; j <= 20; j++) {
      const x = a.x + (b.x - a.x) * j / 21
      const y = a.y + (b.y - a.y) * j / 21
      if (x < 6 || y < 6 || x >= w - 6 || y >= h - 6) continue
      const sample = offset => gray[Math.round(y + ny * offset) * w + Math.round(x + nx * offset)]
      const bg = sample(-4), rim = sample(3), inner = sample(5)
      if (rim >= 245 || inner >= 245) clipped++
      else if (Math.abs(bg - rim) >= 10) visible++
    }
    if (clipped >= 3) glare = true
    if (visible >= 11) supported++
    else if (clipped < 6) return 0
  }
  return glare ? supported : 0
}

// Small perspective-aligned thumbnail. Compare artwork, not just quad position:
// users often slide a new card into exactly the same spot.
function describe(gray, w, corners) {
  const [a, b, c, d] = corners
  const thumb = []
  let edge = 0, glare = 0
  for (let j = 0; j < 8; j++) {
    const v = .15 + j * .045
    for (let i = 0; i < 10; i++) {
      const u = .1 + i * .085
      const at = k => Math.floor((1 - v) * ((1 - u) * a[k] + u * b[k]) + v * ((1 - u) * d[k] + u * c[k]))
      const p = at('y') * w + at('x')
      const value = gray[p]
      thumb.push(value)
      // Do not reward the boundary of a clipped highlight as sharp artwork.
      if (value >= 245) glare++
      else {
        if (gray[p + 1] < 245) edge += Math.abs(value - gray[p + 1])
        if (gray[p + w] < 245) edge += Math.abs(value - gray[p + w])
      }
    }
  }
  return { thumb, quality: Math.round(edge / 80 - glare / 2), clipped: Math.round(100 * glare / thumb.length) }
}

export function inspectFrame(frame, { mode, previous, quick }) {
  // Keep the search and learned profile widths independent of camera resolution.
  const scale = Math.min(1, 192 / Math.min(frame.width, frame.height / 1.4))
  const w = Math.round(frame.width * scale), h = Math.round(frame.height * scale)
  const gray = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = 4 * (Math.floor(y / scale) * frame.width + Math.floor(x / scale))
      gray[y * w + x] = (frame.data[p] * 3 + frame.data[p + 1] * 6 + frame.data[p + 2]) / 10
    }
  }
  const resize = (points, factor) => points.map(p => ({ x: p.x * factor, y: p.y * factor }))
  const prior = previous && resize(previous, scale)
  const result = fit(gray, w, h, prior, mode === 'learned' || mode === 'dual')
  const jump = prior && (!result || result.corners.some((p, i) => distance(p, prior[i]) > 5))
  const visible = jump ? visibleSidesThroughGlare(gray, w, h, prior) : 0
  if (visible >= 3) {
    return { corners: previous, method: 'tracked-glare', support: visible * 25, ...describe(gray, w, prior) }
  }
  const corners = result ? resize(result.corners, 1 / scale) :
    detectCardCorners(frame, frame.width, frame.height, { maxPasses: quick ? 1 : 4 })
  if (!corners) return { corners: null, method: 'miss' }
  return {
    corners, method: result ? (mode === 'learned' || mode === 'dual' ? 'model' : 'edges') : 'contour',
    support: Math.round((result?.support ?? 0) * 100),
    ...describe(gray, w, resize(corners, scale)),
  }
}
