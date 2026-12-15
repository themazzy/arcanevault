// Pure helpers for scripts/sync-precons.mjs — the loader that publishes every
// Commander precon under the official Deckloom account. Tested in
// src/lib/preconCore.test.js; everything with I/O stays in the script.
//
// Source: MTGJSON (MIT, credited on /credits). DeckList.json lists every
// product decklist; each Commander precon has its own decks/<fileName>.json
// with the exact printing (scryfallId) and finish of every card.

export const PRECON_DECK_TYPE = 'Commander Deck'
export const PRECON_TAG = 'Precon'

// Boards a precon file carries that are deck contents. `tokens` and
// `displayCommander` (the oversized display card) are not; `planes` and
// `schemes` (Planechase / Archenemy add-ons) are not Commander deck cards, and
// card_prints excludes those layouts anyway (print-sync-core EXCLUDED_LAYOUTS).
const DECK_BOARDS = [
  ['commander', { board: 'main', isCommander: true }],
  ['mainBoard', { board: 'main', isCommander: false }],
  ['sideBoard', { board: 'side', isCommander: false }],
]

/** Commander precons from DeckList.json, oldest release first. */
export function selectCommanderDecks(deckList) {
  return (Array.isArray(deckList) ? deckList : [])
    .filter(deck => deck?.type === PRECON_DECK_TYPE && deck.fileName && deck.name)
    .sort((a, b) =>
      String(a.releaseDate || '').localeCompare(String(b.releaseDate || ''))
      || String(a.fileName).localeCompare(String(b.fileName)))
}

/**
 * One deck name per precon. `folders` is unique on (user_id, name, type), and
 * WotC has reissued whole decks under the same name (Commander Anthology
 * reprints the 2011-2016 lists), so the first release keeps the plain name and
 * each later one is suffixed with its product's set name.
 *
 * @param decks    selectCommanderDecks() output (oldest first)
 * @param setNames Map/obj of set code -> set name
 * @returns Map fileName -> deck name
 */
export function planDeckNames(decks, setNames = {}) {
  const lookup = code => (setNames instanceof Map ? setNames.get(code) : setNames[code]) || code
  const taken = new Set()
  const out = new Map()
  for (const deck of decks) {
    const plain = String(deck.name).trim()
    let name = plain
    if (taken.has(name.toLowerCase())) name = `${plain} (${lookup(deck.code)})`
    let n = 2
    while (taken.has(name.toLowerCase())) name = `${plain} (${lookup(deck.code)} ${n++})`
    taken.add(name.toLowerCase())
    out.set(deck.fileName, name)
  }
  return out
}

/**
 * The deck's card lines, one per (printing, finish, board, commander), with
 * the precon's exact printing and finish kept. Etched cards are stored as foil:
 * deck_cards has a single foil flag, and an etched-only printing has no
 * non-foil version to fall back to.
 */
export function buildDeckLines(deckData) {
  const merged = new Map()
  for (const [key, { board, isCommander }] of DECK_BOARDS) {
    for (const card of deckData?.[key] || []) {
      const scryfallId = card?.identifiers?.scryfallId
      const qty = Number(card?.count) || 0
      if (!scryfallId || qty <= 0) continue
      const foil = card.isFoil === true || card.isEtched === true
      const lineKey = `${scryfallId}|${foil}|${board}|${isCommander}`
      const prev = merged.get(lineKey)
      if (prev) prev.qty += qty
      else merged.set(lineKey, { scryfallId, name: card.name, qty, foil, board, isCommander })
    }
  }
  return [...merged.values()]
}

/** Every card a deck file lists that this loader does not store, by board. */
export function skippedBoards(deckData) {
  const out = {}
  for (const key of ['planes', 'schemes']) {
    const n = (deckData?.[key] || []).reduce((s, c) => s + (Number(c?.count) || 0), 0)
    if (n) out[key] = n
  }
  return out
}

/**
 * Released on or before `today` (YYYY-MM-DD). WotC publishes precon lists ahead
 * of release; loading one early would date the deck in the future, and the
 * stored date is meant to be the real release. A later run picks it up.
 */
export function isReleased(deck, today) {
  const date = String(deck?.releaseDate || '')
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= today
}

/** Release date → the timestamp stored as created_at / deck_modified_at. */
export function releaseTimestamp(releaseDate) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(releaseDate || ''))
    ? `${releaseDate}T00:00:00Z`
    : null
}

function toArtCrop(uri) {
  return uri ? String(uri).replace('/normal/', '/art_crop/') : null
}

/**
 * The folder description for a precon. Same commander fields DeckBuilder
 * writes (commanders[] plus the legacy primary-commander keys), public, tagged
 * "Precon" so the community browser's tag filter can find or hide them, and a
 * `precon` block that makes the loader idempotent.
 *
 * @param commanderPrints card_prints rows of the commander(s), in deck order
 */
export function buildPreconMeta({ deck, setName, commanderPrints = [] }) {
  const commanders = commanderPrints.map(print => ({
    name: print.name,
    scryfall_id: print.scryfall_id,
    color_identity: print.color_identity || [],
    image_uri: print.image_uri || null,
  }))
  const primary = commanderPrints[0] || null
  const released = deck.releaseDate || null
  return {
    format: 'commander',
    is_public: true,
    tags: [PRECON_TAG],
    deckDescription: `Official decklist of the ${deck.name} Commander precon${setName ? ` from ${setName}` : ''}${released ? `, released ${released}` : ''}. Exact printings and finishes as sold.`,
    ...(primary ? {
      commanders,
      commanderName: primary.name,
      commanderScryfallId: primary.scryfall_id,
      commanderColorIdentity: primary.color_identity || [],
      coverArtUri: primary.art_crop_uri || toArtCrop(primary.image_uri),
    } : {}),
    precon: {
      file: deck.fileName,
      code: deck.code || null,
      released,
      source: 'mtgjson',
    },
  }
}

/** The MTGJSON file name a loaded precon was built from, or null. */
export function preconFileOf(description) {
  try {
    const meta = typeof description === 'string' ? JSON.parse(description || '{}') : (description || {})
    return typeof meta?.precon?.file === 'string' ? meta.precon.file : null
  } catch {
    return null
  }
}
