// Render every test photo once (160 cards x 15 setups) as CardAnalyzer's
// 256-px luminance, with the true corners, for EvalEdges.java.
import fs from 'node:fs'
import path from 'node:path'
import { WORK } from './work.mjs'
import { render, W, H } from './scene.mjs'
import { luminance256 } from './lum.mjs'
const [shard, shards] = (process.argv[2] ?? '0/1').split('/').map(Number)
const probes = JSON.parse(fs.readFileSync(new URL('./test-cards.json', import.meta.url)))
const DIR = path.join(WORK, 'test')
fs.mkdirSync(DIR, { recursive: true })
const SC = (process.env.SCENARIOS ?? 'clean,heavy-glare-top,heavy-glare-center,heavy-glare-streak,heavy-glare-double,white-sleeve,white-sleeve-glare,white-sleeve-dark,tilt-20,tilt-35,tilt-45,dark,stack,sleeve,glare').split(',')
const scale = 256 / W, w = 256, h = Math.round(H * scale)
const truth = []
for (let p = shard; p < probes.length; p += shards) for (const sc of SC) {
  const others = [probes[(p + 7) % probes.length].id, probes[(p + 13) % probes.length].id]
  const { rgba, quad } = await render(probes[p], sc, 0, others)
  const { out } = luminance256(rgba, W, H)
  const f = path.join(DIR, `${p}-${sc}`)
  fs.writeFileSync(f, out)
  const corners = quad.map(c => `${(c.x * scale).toFixed(2)} ${(c.y * scale).toFixed(2)}`).join(' ')
  truth.push(`${f} ${w} ${h} ${corners} ${sc}`, `${f} ${w} ${h} ${corners} role:${probes[p].role}`)
}
// Two lines per photo, one grouped by setup and one by card kind, for EvalEdges.
fs.writeFileSync(path.join(DIR, `list-${shard}`), truth.join('\n') + '\n')
