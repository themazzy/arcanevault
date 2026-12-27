// Edge profiles with known labels, as CardEdges.java sees them: 256-px
// luminance, scanned along rows (left/right) or columns (top/bottom),
// 9 samples 2 px apart from outside to inside. One photo per training
// card and setup; run in shards (node collect-edges.mjs 0/4 ... 3/4).
import fs from 'node:fs'
import path from 'node:path'
import { WORK } from './work.mjs'
import { render, W, H, rng } from './scene.mjs'
const [shard, shards] = (process.argv[2] ?? '0/1').split('/').map(Number)
const cards = JSON.parse(fs.readFileSync(new URL('./training-cards.json', import.meta.url)))
const SC = ['clean', 'glare', 'sleeve', 'dark', 'stack', 'glare-art-top', 'glare-blown-top', 'heavy-glare-top', 'heavy-glare-streak', 'heavy-glare-center', 'white-sleeve', 'white-sleeve-glare', 'white-sleeve-dark', 'tilt-20', 'tilt-35', 'tilt-45']
const scale = 256 / W, w = 256, h = Math.round(H * scale)
import { luminance256 } from './lum.mjs'
const luminance = rgba => luminance256(rgba, W, H).out
const feats = []
const push = (lum, p, step, label) => {
  const v = []
  for (let k = 0; k < 9; k++) { const q = p + (k - 4) * 2 * step; if (q < 0 || q >= lum.length) return; v.push(lum[q]) }
  feats.push(...v, label)
}
const r = rng(4242 + shard)
for (let c = shard; c < cards.length; c += shards) {
  const card = cards[c]
  for (const sc of SC) {
    // Varied tables so the model does not learn this simulator's one background.
    const bgPick = r()
    const bg = bgPick < .25 ? [225 + r() * 25, 222 + r() * 25, 215 + r() * 25] : bgPick < .45 ? [20 + r() * 40, 20 + r() * 40, 25 + r() * 40] : [50 + r() * 150, 40 + r() * 140, 30 + r() * 130]
    const probe = { ...card, bg: sc.includes('dark') ? undefined : bg, tex: r() * 3 }
    const others = [cards[(c + 5) % cards.length].id, cards[(c + 11) % cards.length].id]
    const { rgba, quad } = await render(probe, sc, Math.floor(r() * 3), others)
    const lum = luminance(rgba)
    const q = quad.map(p => ({ x: p.x * scale, y: p.y * scale }))
    // sides: [from, to, vertical scan?, dir] ; dir = +1 when inside is +x/+y
    for (const [a, b, rows, dir] of [[0, 3, true, 1], [1, 2, true, -1], [0, 1, false, 1], [3, 2, false, -1]]) {
      for (let n = 0; n < 12; n++) {
        const t = .08 + r() * .84
        const A = q[a], B = q[b]
        if (rows) { // horizontal scan on row y; edge x
          const y = Math.round(A.y + (B.y - A.y) * t); if (y < 2 || y >= h - 2) continue
          const ex = A.x + (B.x - A.x) * (y - A.y) / (B.y - A.y)
          const at = x => y * w + x
          for (const d of [-1, 0, 1]) { const x = Math.round(ex) + d; if (Math.abs(x - ex) <= 1) push(lum, at(x), dir, 1) }
          for (let m = 0; m < 12; m++) { const d = (r() < .5 ? -1 : 1) * (2.5 + r() * (r() < .5 ? 8 : 40)); const x = Math.round(ex + d); if (x > 9 && x < w - 9) push(lum, at(x), dir, 0) }
        } else {
          const x = Math.round(A.x + (B.x - A.x) * t); if (x < 2 || x >= w - 2) continue
          const ey = A.y + (B.y - A.y) * (x - A.x) / (B.x - A.x)
          const at = y => y * w + x
          for (const d of [-1, 0, 1]) { const y = Math.round(ey) + d; if (Math.abs(y - ey) <= 1) push(lum, at(y), dir * w, 1) }
          for (let m = 0; m < 12; m++) { const d = (r() < .5 ? -1 : 1) * (2.5 + r() * (r() < .5 ? 8 : 40)); const y = Math.round(ey + d); if (y > 9 && y < h - 9) push(lum, at(y), dir * w, 0) }
        }
      }
    }
  }
  console.log(`shard ${shard}: card ${c}`)
}
fs.writeFileSync(path.join(WORK, `edges-${shard}.bin`), Buffer.from(new Float32Array(feats).buffer))
