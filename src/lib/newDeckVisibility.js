// "Make new decks public" (user_settings.new_decks_public, off by default).
//
// Applied to the folder row at insert time, on every path that creates a deck
// from scratch or copies one: Builder's New deck, duplicates, copying someone
// else's public deck, and every "new deck" box in Decks / Collection / Import /
// Scanner. It never touches existing decks.
//
// Deliberately NOT applied to the second half of a linked pair (Make collection
// deck, Edit in Builder): that half takes its partner's visibility instead,
// because the community browser hides the collection side of a pair and shows
// only the builder side — a private builder half would hide a public deck.

const DECK_FOLDER_TYPES = new Set(['deck', 'builder_deck'])

function parseDescription(description) {
  if (description == null || description === '') return {}
  if (typeof description === 'object') return Array.isArray(description) ? null : description
  try {
    const parsed = JSON.parse(description)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Returns the `folders` insert row with `is_public: true` merged into its
 * description when the setting is on and the row is a deck. Anything else —
 * setting off, a binder or wishlist, a group container, a description that is
 * not a JSON object — comes back unchanged.
 */
export function withNewDeckVisibility(row, newDecksPublic) {
  if (!newDecksPublic || !row || !DECK_FOLDER_TYPES.has(row.type)) return row
  const meta = parseDescription(row.description)
  if (!meta || meta.isGroup) return row
  return { ...row, description: JSON.stringify({ ...meta, is_public: true }) }
}

/** The visibility the second half of a linked pair inherits from its partner. */
export function pairedDeckVisibility(partnerMeta) {
  return partnerMeta?.is_public === true || partnerMeta?.is_public === 'true'
    ? { is_public: true }
    : {}
}
