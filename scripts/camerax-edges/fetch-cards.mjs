// Download the PNG of every training and test card from Scryfall into the
// scratch folder (about 330 images, ~250 MB). Already present files are kept.
import fs from 'node:fs'
import path from 'node:path'
import { WORK } from './work.mjs'

const dir = path.join(WORK, 'img')
fs.mkdirSync(dir, { recursive: true })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const cards = ['training-cards.json', 'test-cards.json']
  .flatMap(name => JSON.parse(fs.readFileSync(new URL(`./${name}`, import.meta.url))))
for (const card of cards) {
  const file = path.join(dir, `${card.id}.png`)
  if (fs.existsSync(file)) continue
  if (new URL(card.png).hostname !== 'cards.scryfall.io') throw new Error(`Unexpected image host for ${card.name}`)
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(card.png, { headers: { 'User-Agent': 'DeckLoomCameraXEdges/1.0' } })
    if (res.ok) { fs.writeFileSync(file, Buffer.from(await res.arrayBuffer())); break }
    if (attempt === 4) throw new Error(`${res.status} for ${card.name}`)
    await sleep(1000 * 2 ** attempt)
  }
  await sleep(100)
}
console.log(`${cards.length} card images in ${dir}`)
