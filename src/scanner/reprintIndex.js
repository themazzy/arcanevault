// Each group contains pairs of [global pack row, UTC release day]. The
// high bit starts a new group. The pack row is valid only for this exact
// manifest, after all chunks have been loaded in manifest order.
const START = 0x80000000
const ROW = 0x7fffffff

export function createReprintIndex(buffer, count) {
  const words = new Uint32Array(buffer)
  const starts = new Uint32Array(count)
  let group = 0
  if (words.length % 2) throw new Error('Truncated reprint index')
  for (let i = 0; i < words.length; i += 2) {
    if (words[i] & START) group = i + 1
    const row = words[i] & ROW
    if (!group || row >= count || starts[row] || !words[i + 1]) throw new Error('Invalid reprint row')
    starts[row] = group
  }

  function newest(store, art, allowedSets, today = Math.floor(Date.now() / 86400000)) {
    const start = starts[art.packRow] - 1
    if (!(start >= 0) || store.getCardPublic(art.packRow, null)?.id !== art.id) return art
    let best = art, newestDay = -1
    for (let i = start; i < words.length && (i === start || !(words[i] & START)); i += 2) {
      const row = words[i] & ROW
      const day = words[i + 1]
      // Preserve the actual visual winner on equal dates.
      if (day > today || day < newestDay || (day === newestDay && row !== art.packRow)) continue
      const card = row === art.packRow ? art : store.getCardPublic(row, art.distance)
      if (card?.name !== art.name || (allowedSets?.size && !allowedSets.has(card.setCode))) continue
      best = card
      newestDay = day
    }
    return best
  }
  // Whether another printing shares this exact illustration. Unknown (an
  // unchecked row or another manifest's index) answers true, the safe side:
  // the caller then still reads the collector number.
  newest.hasReprints = (store, art) => !(art?.packRow >= 0 && art.packRow < count) ||
    starts[art.packRow] > 0 || store.getCardPublic(art.packRow, null)?.id !== art.id
  return newest
}
