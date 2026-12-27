import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { createReprintIndex } from '../../src/scanner/reprintIndex.js'

// Never infer shared art from visual proximity or a title alone.
export function recordIllustration(groups, task) {
  const { card, face } = task
  const illustration = card.illustration_id ?? card.card_faces?.[face]?.illustration_id
  const day = Date.parse(card.released_at) / 86400000
  if (!card.oracle_id || !illustration || !Number.isInteger(day) || day <= 0) return
  const key = [card.oracle_id, card.name, task.flavorName, face, illustration].join('|')
  if (!groups.has(key)) groups.set(key, [])
  groups.get(key).push({ key: card.id + '|' + face, day })
}

export function encodeReprints(groups, store) {
  const rows = new Map()
  for (const { id, face } of store.entries()) rows.set(id + '|' + face, rows.size)
  const words = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const present = group.filter(print => rows.has(print.key))
    if (present.length < 2) continue
    for (const [i, print] of present.entries()) {
      words.push(rows.get(print.key) | (i === 0 ? 0x80000000 : 0), print.day)
    }
  }
  const bytes = new Uint32Array(words)
  createReprintIndex(bytes.buffer, store.count)
  return Buffer.from(bytes.buffer)
}

export function writeReprints(directory, groups, store) {
  const buf = encodeReprints(groups, store)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  const file = 'reprints-' + sha256.slice(0, 10) + '.bin'
  writeFileSync(path.join(directory, file), buf)
  return { file, bytes: buf.length, sha256 }
}
