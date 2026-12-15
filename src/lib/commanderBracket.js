// Commander Bracket analyzer — estimates a deck's minimum WotC bracket under
// the rules of the Commander Brackets beta update of 14 December 2026. The
// dated rules data (limits, the categorised Game Changers list) lives in
// commanderBracketRules.js; this module applies it to a deck.
//
// Floors, taking the highest that applies:
//   - Baseline is Bracket 2 (Battlecruiser) for any built list. Bracket 1
//     (Exhibition) has the same measurable limits as 2 and differs only in
//     intent, so it is never auto-assigned — the owner declares it.
//   - Game Changers: 1–3 → 3, 4–6 → 4, 7+ → 5
//   - Permanent Fast Mana (a subset of the Game Changers, spending both
//     allowances): 1–3 → 4, 4+ → 5. Clash allows none.
//   - Two-card combos (Commander Spellbook `included` variants of exactly two
//     cards): any → 4, however expensive. The old "fast combo" mana-value test
//     is gone with the rule it implemented.
//   - Extra turns: more than one extra-turn card, or one card granting several
//     turns → 4. A single ordinary extra turn is allowed through Bracket 3.
//   - Mass land denial → 5.
//   - Tutors and non-Game-Changer fast mana (Sol Ring, rituals) are reported as
//     soft signals only — the December rules have no cap on either.

import {
  BRACKET_RULES_ID,
  GAME_CHANGER_NAMES,
  gameChangerCategory,
} from './commanderBracketRules'

export { BRACKET_RULES_ID }

export const BRACKET_LABELS = {
  1: 'Exhibition',
  2: 'Battlecruiser',
  3: 'Clash',
  4: 'High-Power',
  5: 'Unlimited',
}

// Official 5-bracket system (December 2026 rules).
export const BRACKET_META = {
  1: { label: BRACKET_LABELS[1], color: '#6aaa6a', desc: 'Theme comes before strength. No Game Changers, combos, mass land denial or chained extra turns.' },
  2: { label: BRACKET_LABELS[2], color: '#5a9abb', desc: 'Gradual games with low early pressure. Same limits as Exhibition.' },
  3: { label: BRACKET_LABELS[3], color: '#c9a84c', desc: 'Consistent, interactive decks. Up to three Game Changers, no Permanent Fast Mana, no two-card combos.' },
  4: { label: BRACKET_LABELS[4], color: '#e08a3c', desc: 'Explosive threats and sudden wins. Up to six Game Changers (three Permanent Fast Mana). Combos and extra turns allowed, no mass land denial.' },
  5: { label: BRACKET_LABELS[5], color: '#cc5555', desc: 'No restrictions — winning comes first. Includes cEDH, but not every Unlimited deck is cEDH.' },
}

// Read-only bracket badge lookup for list/browser views that only have the
// persisted bracket number (not a full analyzeBracket() result) to show.
export function resolveBracketBadge(bracket) {
  if (!bracket) return null
  // An out-of-range stored value is bad data, not a Bracket 1 deck — show no
  // badge rather than invent one.
  return BRACKET_META[bracket] || null
}

// Format ids the bracket system applies to. Kept local (not imported from
// deckBuilderApi's FORMATS) so this module stays free of the supabase/scryfall
// dependency graph; deckBuilderApi.test.js asserts the two stay in sync.
export const EDH_FORMAT_IDS = new Set(['commander', 'oathbreaker', 'brawl', 'standardbrawl'])

// Brackets are defined for Commander only. DeckLoom still estimates the other
// command-zone formats on the same scale, and every place the number shows for
// them says it is an unofficial estimate. A missing format means Commander.
export const UNOFFICIAL_BRACKET_NOTE = 'Unofficial estimate: Commander Brackets are defined for Commander only.'
export function isUnofficialBracketFormat(formatId) {
  const id = formatId || 'commander'
  return id !== 'commander' && EDH_FORMAT_IDS.has(id)
}

// Bracket badge for deck tiles/headers that only carry a format id and the
// persisted bracket number. Missing format defaults to commander (same rule
// as the Builder index). Non-EDH formats never show a badge, even when a
// stale bracket is still stored (e.g. the deck's format changed later).
export function deckBracketBadge(formatId, bracket) {
  if (!EDH_FORMAT_IDS.has(formatId || 'commander')) return null
  return resolveBracketBadge(bracket)
}

// What a deck tile, header, filter or sort may show for a deck, from the
// description mirror alone ({ format, bracket, bracketManual, bracketRules }).
// Only a number stamped with the current rules counts: an unstamped number was
// estimated or picked under the pre-December scale, where B4 meant Optimized,
// and must not be shown or filtered as December's B4 High-Power. Those decks
// read as "not yet checked" (null) until the owner's next visit re-estimates
// them. `declared` separates an owner's pick from DeckLoom's estimate.
export function deckBracketSummary(meta, rulesId = BRACKET_RULES_ID) {
  const m = meta || {}
  if (m.bracketRules !== rulesId) return null
  const badge = deckBracketBadge(m.format, Number(m.bracket))
  if (!badge) return null
  return {
    ...badge,
    bracket: Number(m.bracket),
    declared: m.bracketManual === true,
    unofficial: isUnofficialBracketFormat(m.format),
  }
}

// Tooltip/aria text for a summary: label, then who set it.
export function deckBracketTitle(summary) {
  if (!summary) return ''
  const source = summary.declared ? 'Set by the deck owner' : 'Estimated by DeckLoom'
  const note = summary.unofficial ? ` ${UNOFFICIAL_BRACKET_NOTE}` : ''
  return `Bracket ${summary.bracket} · ${summary.label} (${source}). ${summary.desc}${note}`
}

// ── Stored bracket state (deck_bracket_state) ───────────────────────────────
// A deck's bracket choice lives in its deck_bracket_state row; the description
// keeps a mirror ({ bracket, bracketManual, bracketRules }) for list views.
// These helpers are the one place that reads either.

const isBracket = n => Number.isInteger(n) && n >= 1 && n <= 5

// The owner's choices for one deck:
//   declared  a bracket declared under the current rules (null = Auto)
//   legacy    a manual bracket chosen under the pre-December rules that the
//             owner has not reviewed yet — shown, never applied
// Prefers the state row. Without one (no row yet, or the read failed) it falls
// back to the mirror: a manual value is a declaration only when it is stamped
// with the current rules, and anything older is legacy.
export function resolveBracketChoice(state, meta, rulesId = BRACKET_RULES_ID) {
  if (state) {
    const declared = isBracket(state.declared) ? state.declared : null
    const legacy = isBracket(state.legacy_bracket) && !state.legacy_reviewed_at ? state.legacy_bracket : null
    return { declared, legacy }
  }
  const m = meta || {}
  const bracket = Number(m.bracket)
  if (!m.bracketManual || !isBracket(bracket)) return { declared: null, legacy: null }
  return m.bracketRules === rulesId
    ? { declared: bracket, legacy: null }
    : { declared: null, legacy: bracket }
}

// A deck's description with an unreviewed pre-December pick written back in,
// as an unstamped manual bracket. Copies and backups carry the description
// but not the deck_bracket_state row; resolveBracketChoice reads this form as
// legacy, and set_deck_bracket_state seeds the new deck's row from it. Returns
// the meta unchanged when there is nothing pending (no row, a declaration, or
// an already reviewed pick).
export function withPendingLegacyBracket(meta, state) {
  if (!state || isBracket(state.declared) || !isBracket(state.legacy_bracket) || state.legacy_reviewed_at) {
    return meta
  }
  const next = { ...(meta || {}), bracket: state.legacy_bracket, bracketManual: true }
  delete next.bracketRules
  return next
}

// Whether the analyzer's estimate has to be written: no row yet, a different
// number, rows from older rules, or a description mirror that drifted from the
// row (e.g. an older client rewrote it).
export function bracketEstimateNeedsWrite(state, meta, estimate, rulesId = BRACKET_RULES_ID) {
  if (!isBracket(estimate)) return false
  if (!state) return true
  if (state.estimate !== estimate || state.rules_version !== rulesId) return true
  const m = meta || {}
  const effective = isBracket(state.declared) ? state.declared : estimate
  return Number(m.bracket) !== effective
    || !!m.bracketManual !== isBracket(state.declared)
    || m.bracketRules !== rulesId
}

// ── Oracle-text detectors ────────────────────────────────────────────────────
// Patterns derived from real Scryfall oracle text (Armageddon, Jokulhaups,
// Ruination, Sunder, Winter Orb, Stasis, Time Warp, …) — see the test file.

const MLD_PATTERNS = [
  /destroys? all [^.\n]*lands/i,          // Armageddon, Jokulhaups, Ruination, Impending Disaster
  /exiles? all [^.\n]*lands/i,
  /return all lands/i,                    // Sunder
  /sacrifices? all [^.\n]*lands/i,
  /lands don't untap during/i,
  /can't untap more than \w+ (?:land|permanent)/i, // Winter Orb, Static Orb
  /players? skip(?:s)? (?:their|your) untap step/i, // Stasis
  // Fixed-count symmetric land destruction ("each player sacrifices four
  // lands", "target opponent destroys four lands") — Wildfire, Destructive
  // Force, Burning of Xinye, Tectonic Hellion. Scoping to "each player" /
  // "target opponent" as the subject (rather than any "sacrifice N lands")
  // keeps this from matching land-sac activation costs like Keldon Arsonist
  // or Lotus Field, which use singular "land" or aren't symmetric effects.
  /(?:each (?:player|opponent)|target opponent)[^.\n]*(?:sacrifices?|destroys?)[^.\n]*\blands\b/i,
]

// An "except" clause names what an effect spares, so a land named there is
// the opposite of land denial: Elspeth Tirel's "Destroy all other permanents
// except for lands and tokens" read as "destroy all … lands" and flagged a
// mono-white tokens deck as Bracket 5. Cut the clause before matching.
const EXCEPT_CLAUSE_RE = /\bexcept\b[^.\n]*/gi

export function isMassLandDenial(oracleText) {
  const text = (oracleText || '').replace(EXCEPT_CLAUSE_RE, '')
  return MLD_PATTERNS.some(re => re.test(text))
}

const EXTRA_TURN_RE = /takes? (?:an|two|three|x) extra turns?/i
const MULTI_TURN_RE = /takes? (?:two|three|x) extra turns/i

export function isExtraTurn(oracleText) {
  return EXTRA_TURN_RE.test(oracleText || '')
}

// One effect that grants several turns at once ("Target player takes two extra
// turns after this one." — Time Stretch) is on its own the "multiple extra
// turns" the rules cap.
export function grantsMultipleExtraTurns(oracleText) {
  return MULTI_TURN_RE.test(oracleText || '')
}

// Non-land tutor: searches the library for something other than (basic) lands.
// Land ramp (Cultivate, Rampant Growth, fetches) is not a power signal.
const TUTOR_RE = /search(?:es)? (?:your|their) library for /gi
const LAND_ONLY_RE = /^(?:up to \w+ )?(?:a |an |\w+ )?(?:basic |snow )*(?:land|plains|island|swamp|mountain|forest|gate|desert)\b/i

export function isNonlandTutor(oracleText) {
  const text = oracleText || ''
  TUTOR_RE.lastIndex = 0
  let m
  while ((m = TUTOR_RE.exec(text))) {
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 60)
    if (!LAND_ONLY_RE.test(after)) return true
  }
  return false
}

// Fast mana that is NOT on the Game Changers list (the Permanent Fast Mana
// Game Changers are counted by the list itself). Soft signal only — the
// December rules put no cap on Sol Ring, rituals or Lotus Petal.
export const FAST_MANA_NAMES = new Set([
  'sol ring',
  'dark ritual',
  'cabal ritual',
  'lotus petal',
  'rite of flame',
  'pyretic ritual',
  'desperate ritual',
  'seething song',
  'simian spirit guide',
  'elvish spirit guide',
])

// ── Game Changers list ───────────────────────────────────────────────────────

// Set membership must match both full names and the front face of MDFCs
// ("Tergrid, God of Fright // Tergrid's Lantern" ↔ "Tergrid, God of Fright").
export function normalizeGameChangerNames(names) {
  const set = new Set()
  for (const raw of names || []) {
    const name = String(raw || '').trim().toLowerCase()
    if (!name) continue
    set.add(name)
    const front = name.split('//')[0].trim()
    if (front) set.add(front)
  }
  return set
}

const GAME_CHANGER_SET = normalizeGameChangerNames(GAME_CHANGER_NAMES)

// The bundled, reviewed list (commanderBracketRules.js). Kept async and
// returning a Set so existing callers are unchanged; it no longer touches the
// network, so it cannot fail or go stale between rules updates.
export function getGameChangerNames() {
  return GAME_CHANGER_SET
}

export async function fetchGameChangerNames() {
  try {
    // The pre-December runtime cache. Nothing reads it any more.
    localStorage.removeItem('arcanevault_game_changers_v1')
  } catch { /* storage unavailable — nothing to evict */ }
  return GAME_CHANGER_SET
}

// ── Analysis ─────────────────────────────────────────────────────────────────

function matchesGameChanger(cardName, gameChangerNames) {
  const name = String(cardName || '').trim().toLowerCase()
  if (!name) return false
  if (gameChangerNames.has(name)) return true
  const front = name.split('//')[0].trim()
  return gameChangerNames.has(front)
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * @param {Object}   opts
 * @param {Array}    opts.cards          Normalized deck cards (main board incl.
 *                                       commander): { name, oracle_text, cmc, qty }
 * @param {Set}      [opts.gameChangerNames]  Defaults to the bundled list.
 * @param {Array|null} opts.comboCardLists  Arrays of card names per detected
 *                                       combo (from Commander Spellbook), or
 *                                       null when the combo check hasn't run.
 */
export function analyzeBracket({ cards, gameChangerNames = GAME_CHANGER_SET, comboCardLists = null }) {
  const gcSet = gameChangerNames || GAME_CHANGER_SET
  const seen = new Set()
  const unique = []
  for (const card of cards || []) {
    const key = String(card.name || '').toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    unique.push(card)
  }

  const gameChangers = []
  const permanentFastMana = []
  const gameChangersByCategory = {}
  const massLandDenial = []
  const extraTurns = []
  const multiTurnCards = []
  const tutors = []
  const fastMana = []

  for (const card of unique) {
    const lower = card.name.toLowerCase()
    if (matchesGameChanger(card.name, gcSet)) {
      gameChangers.push(card.name)
      // A caller-supplied set may hold a name the bundled list doesn't
      // categorise; it still counts as a Game Changer, just uncategorised.
      const cat = gameChangerCategory(card.name) || 'other'
      ;(gameChangersByCategory[cat] ||= []).push(card.name)
      if (cat === 'pfm') permanentFastMana.push(card.name)
    }
    if (isMassLandDenial(card.oracle_text)) massLandDenial.push(card.name)
    if (isExtraTurn(card.oracle_text)) {
      extraTurns.push(card.name)
      if (grantsMultipleExtraTurns(card.oracle_text)) multiTurnCards.push(card.name)
    }
    if (isNonlandTutor(card.oracle_text)) tutors.push(card.name)
    if (FAST_MANA_NAMES.has(lower)) fastMana.push(card.name)
  }

  // Spellbook returns one entry per combo *variant*; many variants share the
  // same two cards. Dedupe to unique pairs so counts stay honest.
  const seenPairs = new Set()
  const twoCardCombos = []
  for (const names of comboCardLists || []) {
    if ((names || []).length !== 2) continue
    const pairKey = names.map(n => String(n).toLowerCase()).sort().join('|')
    if (seenPairs.has(pairKey)) continue
    seenPairs.add(pairKey)
    twoCardCombos.push({ names })
  }

  // Baseline is Bracket 2 (Battlecruiser). Bracket 1 (Exhibition) has the
  // same measurable limits and differs only in intent, so a clean list cannot
  // be told apart from it — the owner sets 1 manually.
  let bracket = 2
  const reasons = []
  const floor = (level, reason) => {
    if (level > bracket) bracket = level
    reasons.push({ level, reason })
  }

  if (multiTurnCards.length >= 1 || extraTurns.length >= 2) {
    floor(4, multiTurnCards.length && extraTurns.length === 1
      ? `Multiple extra turns (${multiTurnCards[0]})`
      : `${plural(extraTurns.length, 'extra-turn card')} — more than one extra turn`)
  } else if (extraTurns.length === 1) {
    floor(2, `1 extra-turn card (one extra turn is fine through Bracket 3)`)
  }

  const gcCount = gameChangers.length
  if (gcCount >= 7) {
    floor(5, `${gcCount} Game Changers (more than 6)`)
  } else if (gcCount >= 4) {
    floor(4, `${gcCount} Game Changers (more than 3)`)
  } else if (gcCount >= 1) {
    floor(3, plural(gcCount, 'Game Changer'))
  }

  const pfmCount = permanentFastMana.length
  if (pfmCount >= 4) {
    floor(5, `${pfmCount} Permanent Fast Mana (more than 3)`)
  } else if (pfmCount >= 1) {
    floor(4, `${plural(pfmCount, 'Permanent Fast Mana card')} (${permanentFastMana.join(', ')})`)
  }

  if (massLandDenial.length >= 1) {
    floor(5, `Mass land denial (${massLandDenial.join(', ')})`)
  }

  if (twoCardCombos.length >= 1) {
    floor(4, twoCardCombos.length === 1
      ? `Two-card combo (${twoCardCombos[0].names.join(' + ')})`
      : `${twoCardCombos.length} two-card combos (e.g. ${twoCardCombos[0].names.join(' + ')})`)
  }

  return {
    bracket,
    label: BRACKET_LABELS[bracket],
    rulesVersion: BRACKET_RULES_ID,
    reasons,
    gameChangers,
    gameChangersByCategory,
    permanentFastMana,
    massLandDenial,
    extraTurns,
    multiTurnCards,
    tutors,
    fastMana,
    twoCardCombos,
    combosChecked: comboCardLists !== null,
  }
}
