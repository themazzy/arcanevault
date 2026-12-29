import { HashPackStore } from './hashPack.js'
import { hammingDistance } from './hashCore.js'
import model from './verifierModel.js'

// Modern "R 0292 / DSK • EN" and earlier "087/280 U / M19 • EN".
// Require a language marker. Never guess a similar set or substitute digits:
// a single misread digit can give a perfectly valid but different printing.
// The one exception is a padded number's leading zero read as the letter O
// ("R O044", "UO132"): ML Kit did that on 3 of 4 unparsed strips in the APK
// 904 log, and a leading zero is dropped by normalize() anyway, so turning
// that O back into 0 can never produce a different number.
const SET = /(?:^|[^A-Z0-9])([A-Z0-9]{3,4})[ •·+«».\-:*]*(?:EN|DE|FR|IT|JA|ES|PT|RU|KO|ZHS|ZHT|CS|CT)(?![A-Z0-9])/g
const NUMBER = /(?:^|[^A-Z0-9])(?:[CURMSPLTB] *)?(\d{3,5}[A-Z]?)(?: *\/ *\d{2,4})?(?![A-Z0-9])/g
const LEADING_O = /(?<=(?:^|[^A-Z0-9])(?:[CURMSPLTB] *)?)O(?=\d{2,3}[A-Z]?(?![A-Z0-9]))/g
const normalize = number => number.toLowerCase().replace(/^0+(?=\d)/, '')

export function parseCollector(text) {
  if (!text || text.length > 200) return null
  const lines = text.toUpperCase().replace(/\s+/g, ' ')
  const sets = new Set([...lines.matchAll(SET)].map(m => m[1].toLowerCase()))
  if (sets.size !== 1) return null
  const [set] = sets
  const numbers = new Set([...lines.replace(SET, ' ').replace(LEADING_O, '0').matchAll(NUMBER)].map(m => normalize(m[1])))
  if (!/[a-z]/.test(set) || numbers.size !== 1) return null
  return { set, number: [...numbers][0] }
}

// The layout of an OCR reading with every letter masked to A and every digit
// to 9, for the admin log. Shows why a strip did not parse (a missing language
// marker, an O read as a zero, extra digits) without logging the text itself.
export function textShape(text) {
  if (!text) return ''
  return text.toUpperCase().trim().replace(/\s*\n\s*/g, '|').replace(/[ \t]+/g, ' ')
    .replace(/\p{N}/gu, '9').replace(/\p{L}/gu, 'A')
    .replace(/[^A9 |/•·.:+*\-()]/g, '?').slice(0, 48)
}

// Same 12 features as train-scanner-verifier.py. Only evaluate rows of the
// proposed print. The score is a learned similarity, not a calibrated probability.
function visualScore(chunk, local, hashes) {
  if (!hashes?.hash || !hashes.colorHash || !hashes.fullHash || !chunk.full) return 0
  const features = []
  for (const [words, probe] of [[chunk.luma, hashes.hash], [chunk.color, hashes.colorHash], [chunk.full, hashes.fullHash]]) {
    for (let k = 0; k < 8; k += 2) {
      const start = local * 8 + k
      features.push(hammingDistance(words.subarray(start, start + 2), probe.slice(k, k + 2)) / 64)
    }
  }
  let logit = model.bias
  for (const unit of model.units) {
    let v = unit[12]
    for (let i = 0; i < 12; i++) v += features[i] * unit[i]
    logit += Math.max(v, 0) * unit[13]
  }
  return 1 / (1 + Math.exp(-logit))
}

// Search the compact set IDs before decoding strings. No second catalog or
// network round trip. Front and back can share an ID, padded numbers can
// collide across two DIFFERENT IDs, in which case we abstain.
export function lookupCollector(store, key, hashes) {
  let card = null, score = 0
  const decoder = new TextDecoder()
  for (let c = 0; c < store.chunks.length; c++) {
    const chunk = store.chunks[c]
    const set = chunk.sets.indexOf(key.set)
    if (set < 0) continue
    for (let i = 0; i < chunk.count; i++) {
      if (chunk.setIdx[i] !== set) continue
      const [, number] = HashPackStore.rowMeta(chunk, i, decoder)
      if (normalize(number) !== key.number) continue
      const found = store.getCardPublic(store.starts[c] + i, null)
      if (card && found.id !== card.id) return null
      card = found
      // Art Series backs have identical visual descriptors across many
      // printings. They cannot corroborate a collector number.
      const [front, back] = found.name.split(' // ')
      if (!chunk.faces?.[i] || front !== back) score = Math.max(score, visualScore(chunk, i, hashes))
    }
  }
  return card ? { card, score } : null
}

export function titleMatches(text, card) {
  // Ignore punctuation and trailing mana glyphs, but never fuzzy-match
  // a different title or accept an arbitrary short prefix.
  const normalizeTitle = value => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const title = normalizeTitle(text ?? '')
  return [...card.name.split(' // '), card.flavorName].filter(Boolean).some(value => {
    const expected = normalizeTitle(value)
    if (expected.length < 5) return false
    return title === expected || (title.startsWith(expected + ' ') &&
      /^[0-9wubrgcx ]{1,8}$/.test(title.slice(expected.length + 1)))
  })
}

// Tighter crops can truncate characters. Require the same visual
// corroboration as a collector rescue before letting a retry vote.
export function visuallySupported(reading) {
  return reading.score >= .90
}

// Keep readings scoped to a single scan. A failed parse, timeout or unknown
// number leaves the original art result available. A real conflict must not
// silently select an unrelated card.
// Below this the verifier says the crop does not look like the card a
// reading names: a glared frame's misread, or a lower card's number.
export const MISREAD_VISUAL_FLOOR = .5

export function decideDual(art, reads, allowedSets, newestPrinting) {
  let valid = reads.filter(r => r?.card)
  if (allowedSets?.size && (valid.some(r => !allowedSets.has(r.card.setCode)) ||
      (art && !allowedSets.has(art.setCode)))) return { match: null, reason: 'outside locked sets' }
  // An accepted artwork plus a visually supported reading of that same card
  // outweigh one reading the verifier rejects. Phone log, 2026-12-29: Shark
  // Typhoon at 73/30, read frc/44 at .998, was refused because a glared
  // frame (art 107) had read fra/282 at visual 0.
  if (art && valid.some(r => r.card.name === art.name && visuallySupported(r))) {
    valid = valid.filter(r => r.card.name === art.name || r.score >= MISREAD_VISUAL_FLOOR)
  }
  if (!valid.length) {
    if (!art) return { match: null, reason: 'no evidence' }
    const match = newestPrinting?.(art, allowedSets) ?? art
    return { match, reason: match.id === art.id ? 'art' : 'newest same art' }
  }
  const { card } = valid[0]
  if (valid.some(r => r.card.id !== card.id)) return { match: null, reason: 'collector conflict' }
  if (art && art.name !== card.name) return { match: null, reason: 'name conflict' }
  if (art?.id === card.id) return { match: art, reason: 'agreement' }
  const supported = new Set(valid.filter(visuallySupported).map(r => r.frameId))
  if (supported.size >= 2) return { match: card, reason: art ? 'printing refined' : 'collector rescue' }
  // If the default for this exact illustration independently agrees with
  // a clear read, there is no competing printing to resolve. This branch
  // never rescues a failed art match or crosses between illustrations.
  // An unsupported read of that same default changes nothing either: the
  // scan picks exactly what it would have picked with no read at all.
  // Refusing it turned Skrelv's Hive at 91/18 and 92/14 into misses.
  if (art && newestPrinting?.(art, allowedSets)?.id === card.id) {
    return { match: card, reason: supported.size ? 'same art agreement' : 'newest same art' }
  }
  if (!art && new Set(valid.map(r => r.frameId)).size >= 2 && valid.some(r => r.titleConfirmed)) {
    return { match: card, reason: 'collector + title' }
  }
  // With a competing printing, wait for a fresh read rather than quietly
  // assigning a different edition. A single read can never rescue an art miss.
  return { match: null, reason: 'unconfirmed collector' }
}
