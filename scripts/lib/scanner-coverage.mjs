import { recordIllustration } from './scanner-reprints.mjs'

/** One task per face that has its own image. */
function cardFaceTasks(card) {
  if (card.digital || !/^[0-9a-f-]{36}$/.test(card.id ?? '')) return []
  if (card.image_status === 'missing' || card.image_status === 'placeholder') return []
  const tasks = []
  const frontUri = card.image_uris?.normal ?? card.card_faces?.[0]?.image_uris?.normal ?? null
  if (frontUri) {
    tasks.push({
      card, face: 0, imageUri: frontUri,
      flavorName: card.flavor_name ?? card.card_faces?.[0]?.flavor_name ?? '',
    })
  }
  const backUri = card.card_faces?.[1]?.image_uris?.normal ?? null
  if (backUri) {
    tasks.push({
      card, face: 1, imageUri: backUri,
      flavorName: card.flavor_name ?? card.card_faces?.[1]?.flavor_name ?? '',
    })
  }
  return tasks
}

// Stream the bulk export once. Keep only the IDs needed for coverage and
// the download tasks for new faces, not a second copy of the full catalog.
export async function planScannerUpdate(cards, have, readPrint) {
  const sets = new Map(), tasks = [], illustrations = new Map()
  for await (const card of cards) {
    if (card.digital) continue
    const code = card.set
    if (!sets.has(code)) sets.set(code, { code, keys: [], before: 0, unavailable: 0, stale: 0 })
    const group = sets.get(code)
    // A stable Scryfall ID can move to another set or collector number.
    // Flag changes for review without silently rewriting existing records.
    const front = card.id + '|0'
    if (readPrint && have.has(front)) {
      const current = readPrint(front)
      if (current.setCode !== code || current.collNum !== card.collector_number ||
          current.name !== card.name) group.stale++
    }
    const faces = cardFaceTasks(card)
    if (!faces.length) {
      // A placeholder is not a new scan target. Preserve any previous
      // fingerprint and separately report prints that can't be seeded.
      if (!have.has(card.id + '|0')) group.unavailable++
      continue
    }
    for (const task of faces) {
      recordIllustration(illustrations, task)
      const key = card.id + '|' + task.face
      group.keys.push(key)
      if (have.has(key)) group.before++
      else tasks.push(task)
    }
  }
  if (!sets.size) throw new Error('Empty physical catalog')
  return { sets, tasks, illustrations }
}

export function scannerCoverage({ sets }, index) {
  let total = 0, missing = 0, unavailable = 0, stale = 0
  const rows = []
  for (const { code, keys, before, unavailable: pending, stale: changed } of sets.values()) {
    const count = keys.length
    const after = keys.reduce((n, key) => n + Number(index.has(key)), 0)
    total += count
    missing += count - after
    unavailable += pending
    stale += changed
    if (before !== count || after !== count || pending || changed) {
      rows.push(`| ${code} | ${count} | ${before} | ${after} | ${count - after} | ${pending} | ${changed} |`)
    }
  }
  const report = [
    '### Scanner coverage',
    '',
    `${sets.size} physical sets · ${total - missing}/${total} eligible faces · ${missing} missing · ${unavailable} unindexed printings without usable images · ${stale} printings with changed metadata`,
    ...(rows.length ? ['', '| Set | Eligible faces | Before | Now | Missing | Awaiting images | Changed metadata |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: |', ...rows.sort()] : []),
  ].join('\n')
  return { total, missing, unavailable, stale, report }
}
