// Synthetic phone photos. One scene per (card, scenario); each of the three
// samples re-renders it with small hand shake and fresh sensor noise.
import path from 'node:path'
import sharp from 'sharp'
import { perspectiveTransform } from '../../src/scanner/visionCore.js'
import { WORK } from './work.mjs'

export const W = 1080, H = 1920
export const SCENARIOS = (process.env.SCENARIOS ?? 'clean,glare,sleeve,dark,stack').split(',')
// Artwork box on the card (ART 38,66,424x248 of 500x700): u .076-.924, v .094-.449.
// Glare is drawn in card coordinates so it lands on the same part of every card.
const spot = (cu, cv, r, s) => (u, v) => { const d = Math.hypot((u - cu) * .714, v - cv) / r; return d >= 1 ? 0 : s * (1 - d) * (1 - d) }
const band = (cv, ang, half, s) => (u, v) => { const d = Math.abs((v - cv) * Math.cos(ang) - (u - .5) * .714 * Math.sin(ang)); return d >= half ? 0 : s * (1 - d / half) ** 2 }
export const GLARE = {
  'glare-art-top':    j => spot(.5 + j[0], .14 + j[1], .19, 270),
  'glare-art-center': j => spot(.5 + j[0], .27 + j[1], .19, 270),
  'glare-art-side':   (j, side) => spot((side ? .2 : .8) + j[0], .24 + j[1], .17, 270),
  'glare-top-streak': j => band(.13 + j[1], .35, .06, 240),
  'glare-double':     j => { const a = spot(.27 + j[0], .15 + j[1], .14, 260), b = spot(.72 + j[0], .34 + j[1], .14, 260); return (u, v) => a(u, v) + b(u, v) },
  'glare-blown-top':  j => spot(.5 + j[0], .17 + j[1], .28, 420),
  'heavy-glare-top':    j => spot(.5 + j[0], .16 + j[1], .34, 600),
  'heavy-glare-center': j => spot(.5 + j[0], .27 + j[1], .34, 600),
  'heavy-glare-streak': j => band(.17 + j[1], .35, .11, 450),
  'heavy-glare-double': j => { const a = spot(.25 + j[0], .14 + j[1], .2, 500), b = spot(.74 + j[0], .34 + j[1], .2, 500); return (u, v) => a(u, v) + b(u, v) },
}
export const LABELS = {
  clean: 'Plain table, small tilt',
  glare: 'Lamp glare on the card',
  sleeve: 'Sleeved card with plastic shine',
  dark: 'Dark playmat, dim light',
  stack: 'Uneven stack (two cards peeking out underneath)',
}

export function rng(seed) {
  let a = seed >>> 0
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const hashStr = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0 }

const cache = new Map()
export async function cardImage(id) {
  if (!cache.has(id)) {
    const { data, info } = await sharp(path.join(WORK, 'img', `${id}.png`)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    cache.set(id, { data, w: info.width, h: info.height })
    if (cache.size > 40) cache.delete(cache.keys().next().value)
  }
  return cache.get(id)
}

function quadFor(cx, cy, ch, deg, persp, r) {
  const cw = ch * 63 / 88, a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a)
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => {
    const px = x * cw / 2, py = y * ch / 2
    return { x: cx + px * c - py * s + (r() * 2 - 1) * persp, y: cy + px * s + py * c + (r() * 2 - 1) * persp }
  })
}

// Draw a card image into the frame through the quad (alpha-composited, bilinear).
function drawCard(frame, img, quad, shade = 1, glare = null) {
  const Hm = perspectiveTransform(quad, [{ x: 0, y: 0 }, { x: img.w, y: 0 }, { x: img.w, y: img.h }, { x: 0, y: img.h }])
  const xs = quad.map(p => p.x), ys = quad.map(p => p.y)
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(W, Math.ceil(Math.max(...xs)))
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(H, Math.ceil(Math.max(...ys)))
  const d = img.data, iw = img.w, ih = img.h
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const z = Hm[6] * x + Hm[7] * y + Hm[8]
    const u = (Hm[0] * x + Hm[1] * y + Hm[2]) / z, v = (Hm[3] * x + Hm[4] * y + Hm[5]) / z
    if (u < 0 || v < 0 || u >= iw - 1 || v >= ih - 1) continue
    const u0 = u | 0, v0 = v | 0, fu = u - u0, fv = v - v0
    const p = (v0 * iw + u0) * 4, q = p + iw * 4
    const o = (y * W + x) * 4
    const al = ((d[p + 3] * (1 - fu) + d[p + 7] * fu) * (1 - fv) + (d[q + 3] * (1 - fu) + d[q + 7] * fu) * fv) / 255
    if (al <= 0) continue
    for (let k = 0; k < 3; k++) {
      const val = ((d[p + k] * (1 - fu) + d[p + 4 + k] * fu) * (1 - fv) + (d[q + k] * (1 - fu) + d[q + 4 + k] * fu) * fv) * shade
      frame[o + k] = frame[o + k] * (1 - al) + val * al
    }
    if (glare) { const add = glare(u / iw, v / ih) * al; if (add > 0) { frame[o] += add; frame[o + 1] += add; frame[o + 2] += add } }
  }
}

function inQuad(q, px, py) {
  let inside = false
  for (let i = 0, j = 3; i < 4; j = i++) {
    const xi = q[i].x, yi = q[i].y, xj = q[j].x, yj = q[j].y
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}
function bbox(q) {
  const xs = q.map(p => p.x), ys = q.map(p => p.y)
  return [Math.max(0, Math.floor(Math.min(...xs))), Math.min(W, Math.ceil(Math.max(...xs))), Math.max(0, Math.floor(Math.min(...ys))), Math.min(H, Math.ceil(Math.max(...ys)))]
}
function expand(q, f) {
  const cx = q.reduce((s, p) => s + p.x, 0) / 4, cy = q.reduce((s, p) => s + p.y, 0) / 4
  return q.map(p => ({ x: cx + (p.x - cx) * (1 + f), y: cy + (p.y - cy) * (1 + f) }))
}
// Elongated specular band (lamp or window reflected off plastic or gloss).
function streak(f, quad, ang, off, half, strength) {
  const cx = quad.reduce((s, p) => s + p.x, 0) / 4, cy = quad.reduce((s, p) => s + p.y, 0) / 4
  const dx = Math.cos(ang), dy = Math.sin(ang)
  const [x0, x1, y0, y1] = bbox(quad)
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (!inQuad(quad, x, y)) continue
    const dd = Math.abs((x - cx) * dy - (y - cy) * dx - off)
    if (dd > half) continue
    const t = 1 - dd / half, add = strength * t * t
    const o = (y * W + x) * 4
    f[o] += add; f[o + 1] += add; f[o + 2] += add
  }
}
function hotspot(f, cx, cy, r, s) {
  for (let y = Math.max(0, cy - r | 0); y < Math.min(H, cy + r | 0); y++) for (let x = Math.max(0, cx - r | 0); x < Math.min(W, cx + r | 0); x++) {
    const d = Math.hypot(x - cx, y - cy) / r
    if (d >= 1) continue
    const add = s * (1 - d) * (1 - d), o = (y * W + x) * 4
    f[o] += add; f[o + 1] += add; f[o + 2] += add
  }
}

/** Render one sample. Returns { rgba (Uint8ClampedArray 1080x1920), quad }. */
export async function render(probe, scenario, sample, others) {
  const sr = rng(hashStr(probe.id + scenario))          // fixed per scene
  const nr = rng(hashStr(probe.id + scenario + sample))  // changes per sample
  const f = new Float32Array(W * H * 4)
  const base = probe.bg ? probe.bg : scenario === 'dark' || scenario === 'white-sleeve-dark' ? [30, 28, 30] : scenario === 'stack' ? [92, 80, 66] : [104, 92, 78]
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4
    const tex = scenario === 'dark' ? Math.sin(x * 0.004 + Math.cos(y * 0.003) * 2) * 6
      : (probe.tex ?? 1) * (Math.sin((x + y * 0.2) * 0.02) * 7 + Math.sin(x * 0.13 + y * 0.01) * 3)
    const vig = 1 - 0.25 * (((x - W / 2) / W) ** 2 + ((y - H / 2) / H) ** 2)
    f[o] = (base[0] + tex) * vig; f[o + 1] = (base[1] + tex) * vig; f[o + 2] = (base[2] + tex) * vig; f[o + 3] = 255
  }
  const ch = 1150 * (0.92 + sr() * 0.12)
  const deg = (sr() * 2 - 1) * (scenario === 'clean' ? 6 : 4)
  const cx = W / 2 + (sr() * 2 - 1) * 40 + (nr() * 2 - 1) * 4
  const cy = H / 2 + (sr() * 2 - 1) * 60 + (nr() * 2 - 1) * 4
  const shake = (nr() * 2 - 1) * 0.5
  const pr = rng(hashStr(probe.id + scenario + 'p'))
  const TILT = { 'tilt-20': [.86, .93], 'tilt-35': [.72, .80], 'tilt-45': [.62, .71] }[scenario]
  let quad = quadFor(cx, cy, ch, deg + shake, 14, pr)
  if (TILT) {
    // Near (bottom) edge keeps its width; the card's height foreshortens
    // toward the bottom edge and the far (top) edge shrinks toward its midpoint.
    const bx = (quad[2].x + quad[3].x) / 2, by = (quad[2].y + quad[3].y) / 2
    const top = [0, 1].map(i => ({ x: bx + (quad[i].x - bx) * TILT[1], y: by + (quad[i].y - by) * TILT[1] }))
    const mx = (top[0].x + top[1].x) / 2, my = (top[0].y + top[1].y) / 2
    quad = [...top.map(c => ({ x: mx + (c.x - mx) * TILT[0], y: my + (c.y - my) * TILT[0] })), quad[2], quad[3]]
    const sy = (H / 2 + 40) - (quad[0].y + quad[3].y) / 2
    quad = quad.map(c => ({ x: c.x, y: c.y + sy * 0.5 }))
  }
  if (scenario === 'stack') {
    const sign = sr() < .5 ? -1 : 1
    for (let k = 2; k >= 1; k--) {
      const img = await cardImage(others[k - 1])
      const q = quadFor(cx + sign * k * (14 + sr() * 18), cy + k * (22 + sr() * 28), ch, deg + (sr() * 2 - 1) * 3, 10, pr)
      drawCard(f, img, q, 0.93)
    }
  }
  const whiteSleeve = scenario.startsWith('white-sleeve')
  const sleeveQ = scenario === 'sleeve' || whiteSleeve ? expand(quad, whiteSleeve ? 0.045 : 0.035) : null
  if (sleeveQ) {
    const [x0, x1, y0, y1] = bbox(sleeveQ)
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (inQuad(sleeveQ, x, y)) { const o = (y * W + x) * 4; for (let k = 0; k < 3; k++) f[o + k] = whiteSleeve ? 228 + (k === 2 ? 4 : 0) : f[o + k] * .92 + 26 }
  }
  const g = GLARE[scenario]?.([(nr() * 2 - 1) * .015, (nr() * 2 - 1) * .01], sr() < .5)
  drawCard(f, await cardImage(probe.id), quad, 1, g)
  if (sleeveQ) {
    const [x0, x1, y0, y1] = bbox(sleeveQ)
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (inQuad(sleeveQ, x, y)) {
      const o = (y * W + x) * 4
      f[o] = 128 + (f[o] - 128) * .88 + 6; f[o + 1] = 128 + (f[o + 1] - 128) * .88 + 10; f[o + 2] = 128 + (f[o + 2] - 128) * .88 + 16
    }
    streak(f, sleeveQ, Math.PI / 3 + (sr() - .5) * .8, (sr() * 2 - 1) * 220 + (nr() * 2 - 1) * 10, 70 + sr() * 70, 120 + sr() * 80)
  }
  if (scenario === 'glare') {
    const gx = cx + (sr() * 2 - 1) * 200 + (nr() * 2 - 1) * 8, gy = cy + (sr() * 2 - 1) * 300 + (nr() * 2 - 1) * 8
    hotspot(f, gx, gy, 260 + sr() * 120, 210)
  }
  const gain = scenario === 'dark' ? 0.55 : 1
  const noise = scenario === 'dark' ? 9 : 3
  if (scenario === 'white-sleeve-glare') hotspot(f, cx + (sr() * 2 - 1) * 150, cy - 250 + (nr() * 2 - 1) * 8, 300, 260)
  const out = new Uint8ClampedArray(W * H * 4)
  // 3x3 box blur (lens/sensor softness), gain, noise.
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4
    const n = (nr() * 2 - 1) * noise
    for (let k = 0; k < 3; k++) {
      let s = 0
      for (let dy = -1; dy <= 1; dy++) { const yy = Math.min(H - 1, Math.max(0, y + dy)); for (let dx = -1; dx <= 1; dx++) s += f[(yy * W + Math.min(W - 1, Math.max(0, x + dx))) * 4 + k] }
      out[o + k] = s / 9 * gain + n
    }
    out[o + 3] = 255
  }
  return { rgba: out, quad }
}

export async function jpegRoundTrip(rgba, w, h, quality, outW = w, outH = h) {
  const buf = await sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), { raw: { width: w, height: h, channels: 4 } })
    .resize(outW, outH, { fit: 'fill' }).jpeg({ quality }).toBuffer()
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), width: info.width, height: info.height }
}
