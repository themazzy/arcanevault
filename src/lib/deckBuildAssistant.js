// Commander "build from collection" assistant.
//
// This module is pure and synchronous (except `enrichPlanWithEdhrec`, which
// wraps a single network call): given a commander, the user's owned cards, and
// Scryfall metadata, it sorts color-legal owned cards into a small set of
// *coarse build roles* (Ramp, Draw, Removal, …) and compares each
// role's count against a target quota, surfacing the gaps a player should fill.
//
// It deliberately reuses the existing functional classifier in cardCategory.js
// rather than re-deriving roles — `coarseRole()` is just a bucketing layer over
// `getCardCategoryFromCard`.

import { getCardCategoryFromCard } from './cardCategory'
import { getCardLegalityWarnings } from './deckLegality'
import { isMassLandDenial, isExtraTurn, grantsMultipleExtraTurns } from './commanderBracket'
import { isPermanentFastMana, BRACKET_LIMITS } from './commanderBracketRules'
import { cardNameMatchKeys, isGroupFolder } from './deckBuilderHelpers'
import { isBasicLandName } from './basicLands'
import {
  ROLE_RAMP, ROLE_DRAW, ROLE_REMOVAL, ROLE_WIPE,
  ROLE_PROTECTION, ROLE_WINCON, ROLE_SYNERGY, ROLE_LANDS, ROLE_ORDER,
} from './buildRoles'
import { deriveEnablerTargets, deriveTypeFloors, deriveTopEndAllowance,
  deriveDrawExpensiveShare, cardEnablers } from './engineEnablers'
import { cardRoleTags } from './cardRoles'

// ── Coarse role taxonomy ──────────────────────────────────────────────────────
// Collapses the ~30 granular categories from getCardCategory into the 8 build
// roles a deckbuilder reasons about. Anything not listed (Creature, Artifact,
// Enchantment, Instant, Sorcery, Planeswalker, Other type-fallbacks) falls
// through to Synergy — those are the deck's "stuff" that fills the remainder.

export {
  ROLE_RAMP, ROLE_DRAW, ROLE_REMOVAL, ROLE_WIPE,
  ROLE_PROTECTION, ROLE_WINCON, ROLE_SYNERGY, ROLE_LANDS, ROLE_ORDER,
}

// Granular category (from getCardCategory) → coarse role. Categories absent
// here resolve to Synergy via COARSE_ROLE_MAP's lookup default.
export const COARSE_ROLE_MAP = {
  Ramp: ROLE_RAMP,
  'Cost Reduction': ROLE_RAMP,

  'Card Draw': ROLE_DRAW,
  Tutor: ROLE_DRAW,

  Removal: ROLE_REMOVAL,
  Burn: ROLE_REMOVAL,
  Counterspell: ROLE_REMOVAL,

  'Board Wipe': ROLE_WIPE,

  Protection: ROLE_PROTECTION,

  Combo: ROLE_WINCON,
  'Extra Turns': ROLE_WINCON,
  Drain: ROLE_WINCON,
  Finisher: ROLE_WINCON,

  Land: ROLE_LANDS,

  // Everything else (Tokens, Anthem, +1/+1 Counters, Sacrifice, Blink,
  // Landfall, Lifegain, Copy, Doublers, Cheat, Graveyard, Mill, Discard, Stax,
  // Evasion, Creature, Artifact, Enchantment, Instant, Sorcery, Planeswalker,
  // Other) → Synergy, handled by the default in `granularToCoarse`.
}

export function granularToCoarse(granularCategory) {
  return COARSE_ROLE_MAP[granularCategory] || ROLE_SYNERGY
}

// EDHREC cardviews carry no oracle text, so not-owned upgrades can't go through
// the regex classifier. Their EDHREC section header is the best functional hint
// we have ("Mana Artifacts" → Ramp, "Card Draw" → Draw, …). Returns a
// coarse role or null when the header is type-based ("Creatures", "Instants")
// and the caller should fall back to type-line classification.
export function edhrecHeaderToRole(header = '') {
  const h = header.toLowerCase()
  if (/\bland/.test(h)) return ROLE_LANDS
  if (/\bramp\b|mana (rock|artifact|dork)|mana artifact/.test(h)) return ROLE_RAMP
  if (/card (draw|advantage)|\bdraw\b/.test(h)) return ROLE_DRAW
  if (/board ?wipe|sweeper|wrath/.test(h)) return ROLE_WIPE
  if (/protect/.test(h)) return ROLE_PROTECTION
  if (/removal|interaction|counter/.test(h)) return ROLE_REMOVAL
  return null
}

/** Coarse build role for an owned card row + its Scryfall metadata. */
// One role per card, and Synergy is where anything unplaceable lands.
//
// That looks like a bug and isn't. On a real EDHREC pool 6.9% of cards fall to
// Synergy even though cardRoleTags' strict role set knows better -- Ashnod's
// Altar ramps, Grim Haruspex draws, Spore Frog protects. Routing those to their
// "correct" role was built, tested and measured over 51 commanders on both
// paths, and it made decks WORSE on the metrics that matter:
//
//                        blind            binder
//   engine coverage      92.2 -> 91.0     91.7 -> 91.5
//   enablers missing      3.75 -> 4.35     4.67 -> 4.76
//   net card advantage   14.5 -> 13.6     15.7 -> 14.7
//   commander by T5      70.9 -> 70.5     73.9 -> 73.3
//
// The mechanism: Synergy is a catch-all with a large quota, and that is exactly
// what makes it useful. Ashnod's Altar filed as Synergy gets picked on its
// commander-specific merit and incidentally supplies the sacrifice outlet the
// engine pass wants. Filed as Ramp it competes with Sol Ring and Arcane Signet
// and never gets picked at all -- which is why engine coverage FELL when the
// enablers were "correctly" classified.
//
// So the catch-all is load-bearing: it is where narrow, commander-specific
// cards get a slot they would lose in a head-to-head against generic staples.
// Don't re-fix this without re-running the harness on both paths.
export function coarseRole(card, sfCard) {
  return granularToCoarse(getCardCategoryFromCard(card, sfCard))
}

// Resolve the build role of a card already in the deck. Oracle-text
// classification wins when it's confident (a non-Synergy role), since it's the
// most reliable signal; otherwise we defer to the plan's EDHREC-derived role
// (which can re-bucket cards the regex misses, e.g. a mana rock with no cached
// oracle). This ordering stops a stale/empty plan role from overriding a
// correct oracle classification — which was collapsing every role into Synergy
// when the assistant opened on a filled deck.
export function roleOfDeckCard(dc, sfMap, roleByName) {
  const sfCard = sfMap?.[dc?.scryfall_id] || null
  const byOracle = coarseRole(dc, sfCard)
  if (byOracle !== ROLE_SYNERGY) return byOracle
  // Try the front-face key too — EDHREC upgrade entries name DFCs by front face
  for (const key of cardNameMatchKeys(dc?.name)) {
    const role = roleByName?.get(key)
    if (role) return role
  }
  return ROLE_SYNERGY
}

// Live per-role counts from the actual deck contents (commander excluded),
// using roleOfDeckCard so the progress bars match how the steps display cards.
//
// ONE CARD COUNTS ONCE, even when it does two jobs. Deadly Dispute ramps and
// draws; it fills the Ramp quota and is invisible to Draw. 11.3% of a real
// EDHREC pool is like that, so this is a deliberate choice, not an oversight.
//
// Crediting every role a card fills was built and measured over 51 commanders on
// both paths. It is a genuine trade, not a win:
//
//                        blind            binder
//   commander by T5      71.1 -> 71.8     73.9 -> 75.6   better
//   mana screwed          6.53 -> 6.41     6.29 -> 5.97  better
//   colour screwed        9.63 -> 9.76     0.80 -> 0.66  mixed
//   engine coverage      92.5 -> 91.2     91.7 -> 89.9   WORSE
//   net card advantage   14.4 -> 13.4     15.7 -> 14.3   WORSE
//
// Multi-credit satisfies each quota with fewer cards, so the freed slots go to
// the spillover pass and the deck comes out cheaper and smoother — it casts its
// commander sooner and floods/screws less. But it genuinely draws fewer cards
// (net card advantage sums cards drawn, not labels) and holds fewer of the
// enablers its commander needs, and the engine pass cannot make that up because
// it runs out of PROVIDERS in the pool rather than budget.
//
// Kept single-credit: a deck that reliably does its commander's thing beats one
// that deploys a turn earlier and then does less. Revisit with the harness, not
// by reasoning about it — and note the targets in COMMANDER_TEMPLATE are set for
// single-credit, so switching also means re-deriving those.
export function countByRole(deckCards, sfMap, roleByName) {
  const counts = new Map(ROLE_ORDER.map(r => [r, 0]))
  for (const dc of deckCards || []) {
    if (dc?.is_commander) continue
    const role = roleOfDeckCard(dc, sfMap, roleByName)
    counts.set(role, (counts.get(role) || 0) + (dc.qty || 1))
  }
  return counts
}

// Pick the cheapest English printing from candidates already sorted
// cheapest-first. `langById` maps a printing's scryfall id → its language.
// Returns the chosen candidate (so a foreign printing that happens to be
// cheaper is skipped), or null when none of the candidates are English.
export function pickCheapestEnglish(candidates, langById) {
  for (const c of candidates || []) {
    if (c?.id && langById?.get?.(c.id) === 'en') return c
  }
  return null
}

// ── Binder availability ───────────────────────────────────────────────────────
// Owned copies available for building are the BINDER-placed ones: a card whose
// every placement is a collection-deck allocation is already in use by another
// deck and must not be offered as "from your collection". Group folders are
// organisational containers and never hold cards. Returns the Set of cards.id
// values with at least one binder placement; callers pre-filter
// analyzeBuildPlan's ownedCards with it.
//
// `skipIds` are binders the player chose to keep out of building (a trade
// binder, cards set aside to sell); copies there count as owned elsewhere.
export function binderPlacedCardIds(folders, folderCards, skipIds = null) {
  const binderIds = usableBinderIds(folders, skipIds)
  const out = new Set()
  for (const fc of folderCards || []) {
    if (fc?.card_id && binderIds.has(fc.folder_id) && (fc.qty ?? 1) > 0) out.add(fc.card_id)
  }
  return out
}

function usableBinderIds(folders, skipIds) {
  const ids = new Set()
  for (const f of folders || []) {
    if (f?.type === 'binder' && f.id && !isGroupFolder(f) && !skipIds?.has?.(f.id)) ids.add(f.id)
  }
  return ids
}

// Copies per card name, split into `free` (placed in a usable binder, so a
// build may take them) and `other` (owned, but allocated to a collection deck
// or sitting in a skipped binder). Counted per copy from the placement
// quantities, never per name, so three needed basics with one free copy read
// as one free and two missing.
//
// `extraFree` are placements that count as free for THIS deck only: the
// allocations of its own linked collection deck, which already hold the cards.
// With no folder data (a failed local read) every owned copy is free, the same
// fallback the owned pool uses.
// Returns Map<nameKey, { free, other }>, each name under every match key
// (cardNameMatchKeys), so a double-faced card is found by its front face too.
export function binderStockByName({ owned = [], folders = null, folderCards = null, skipIds = null, extraFree = [] } = {}) {
  const known = !!folders && !!folderCards
  const binderIds = usableBinderIds(folders, skipIds)
  const freeById = new Map()
  if (known) {
    for (const fc of folderCards) {
      if (!fc?.card_id || !binderIds.has(fc.folder_id)) continue
      freeById.set(fc.card_id, (freeById.get(fc.card_id) || 0) + Math.max(0, fc.qty ?? 1))
    }
  }
  const extraById = new Map()
  for (const a of extraFree || []) {
    if (a?.card_id) extraById.set(a.card_id, (extraById.get(a.card_id) || 0) + Math.max(0, a.qty ?? 1))
  }
  const stock = new Map()
  for (const c of owned || []) {
    if (!c?.name) continue
    const total = Math.max(0, c.qty ?? 1)
    let free = known ? Math.min(total, freeById.get(c.id) || 0) : total
    free += Math.min(total - free, extraById.get(c.id) || 0)
    const other = total - free
    for (const k of cardNameMatchKeys(c.name)) {
      const s = stock.get(k) || { free: 0, other: 0 }
      s.free += free
      s.other += other
      stock.set(k, s)
    }
  }
  return stock
}

// Whether a card costing `cost` still fits a total spending limit once
// `spent` is already committed. A card you have free costs 0. An unpriced card
// (cost null/undefined) never fits a limit: the cap is hard, so a card we
// can't price is left out rather than assumed cheap. `limit` null = no limit.
export function fitsSpendLimit(limit, spent, cost) {
  if (limit == null) return true
  if (cost == null || !Number.isFinite(cost)) return false
  return (spent || 0) + cost <= limit + 1e-9
}

// ── Commander deck template ───────────────────────────────────────────────────
// Target quotas for a typical Commander deck. `ideal` drives gap math and the
// wizard progress bars; `min` flags a role as under-built. Synergy is the
// remainder: whatever's left after the other roles + lands fill the 100 slots.
// Tunable in one place.

export const COMMANDER_DECK_SIZE = 100 // includes the commander

export const COMMANDER_TEMPLATE = {
  [ROLE_LANDS]: { min: 36, ideal: 37 },
  [ROLE_RAMP]: { min: 10, ideal: 11 },
  [ROLE_DRAW]: { min: 10, ideal: 12 },
  [ROLE_REMOVAL]: { min: 8, ideal: 10 },
  [ROLE_WIPE]: { min: 2, ideal: 3 },
  [ROLE_PROTECTION]: { min: 3, ideal: 4 },
  [ROLE_WINCON]: { min: 3, ideal: 10 },
  [ROLE_SYNERGY]: 'remainder', // remainder shrinks by the net +3 above (15 → 12)
}

// ── Face-aware card text ──────────────────────────────────────────────────────
// MDFC / transform / split cards carry their second half in card_faces[]. A
// cached entry's top-level oracle_text/type_line is the front face only (or,
// for a card_prints-sourced entry, both faces already joined). To reason about
// the WHOLE card — a back-face land that taps for mana, a back-face Armageddon,
// the land half of a spell//land MDFC — we scan every face's text/type together.
// Duplication (when the top-level field already concatenates faces) is harmless:
// these strings are only regex-scanned / substring-tested, never displayed.
export function faceOracleText(sf, card) {
  const parts = []
  const top = sf?.oracle_text ?? card?.oracle_text
  if (top) parts.push(top)
  for (const f of sf?.card_faces || []) if (f?.oracle_text) parts.push(f.oracle_text)
  return parts.join('\n')
}
export function faceTypeLine(sf, card) {
  const parts = []
  const top = sf?.type_line ?? card?.type_line
  if (top) parts.push(top)
  for (const f of sf?.card_faces || []) if (f?.type_line) parts.push(f.type_line)
  return parts.join(' // ')
}

// ── Bracket flags ─────────────────────────────────────────────────────────────
// Does a card raise the deck's Commander Bracket? Game Changers are matched by
// name (works for unowned EDHREC upgrades too, where we have no oracle text);
// mass land denial / extra turns need oracle text (owned cards). Both faces are
// scanned, so a back-face Armageddon / extra-turn on an MDFC is caught. Returns
// { label, level } (the bracket floor the card implies) or null.
//
// This is a per-card signal for the badges. It cannot see deck-wide caps (a
// fourth Game Changer, a fourth Permanent Fast Mana); auto-fill uses the
// running totals below for that.
export function bracketFlagFor(name, sfCard, gameChangerNames) {
  const lower = String(name || '').toLowerCase()
  if (gameChangerNames && (gameChangerNames.has(lower) || gameChangerNames.has(lower.split('//')[0].trim()))) {
    // Permanent Fast Mana is a Game Changer Clash does not allow at all.
    return isPermanentFastMana(name)
      ? { label: 'Fast mana', level: 4 }
      : { label: 'Game Changer', level: 3 }
  }
  const oracle = faceOracleText(sfCard)
  if (oracle && isMassLandDenial(oracle)) return { label: 'Land denial', level: 5 }
  if (oracle && grantsMultipleExtraTurns(oracle)) return { label: 'Extra turns', level: 4 }
  if (oracle && isExtraTurn(oracle)) return { label: 'Extra turn', level: 2 }
  return null
}

// ── Deck-wide bracket allowance ──────────────────────────────────────────────
// bracketFlagFor answers "does this card raise the bracket on its own"; the
// December 2026 caps are deck totals, so auto-fill also needs "does this card
// fit what the deck (and the picks already made this run) have left". A fourth
// Game Changer is fine for High-Power and not for Clash, a fourth Permanent Fast
// Mana is not fine for High-Power, and a second extra-turn card is what makes
// "multiple extra turns".

// The facts about one card that count against a bracket target. Game Changers
// match by name (front face too); the rest need Oracle text, so an unowned
// upgrade with no text only counts as a Game Changer — the same limit
// bracketFlagFor has.
export function bracketFactsFor(name, sfCard, gameChangerNames) {
  const lower = String(name || '').toLowerCase()
  const gc = !!gameChangerNames && (gameChangerNames.has(lower) || gameChangerNames.has(lower.split('//')[0].trim()))
  const oracle = faceOracleText(sfCard)
  const extraTurn = !!oracle && isExtraTurn(oracle)
  return {
    gc,
    pfm: gc && isPermanentFastMana(name),
    mld: !!oracle && isMassLandDenial(oracle),
    extraTurn,
    multiTurn: extraTurn && grantsMultipleExtraTurns(oracle),
  }
}

export const EMPTY_BRACKET_TOTALS = Object.freeze({ gc: 0, pfm: 0, mld: 0, extraTurns: 0, multiTurn: 0 })

// Running totals from an analyzeBracket() result (the deck as it stands).
export function bracketTotalsFromAnalysis(analysis) {
  if (!analysis) return { ...EMPTY_BRACKET_TOTALS }
  return {
    gc: analysis.gameChangers?.length || 0,
    pfm: analysis.permanentFastMana?.length || 0,
    mld: analysis.massLandDenial?.length || 0,
    extraTurns: analysis.extraTurns?.length || 0,
    multiTurn: analysis.multiTurnCards?.length || 0,
  }
}

export function addBracketFacts(totals, facts) {
  if (!facts) return totals
  return {
    gc: totals.gc + (facts.gc ? 1 : 0),
    pfm: totals.pfm + (facts.pfm ? 1 : 0),
    mld: totals.mld + (facts.mld ? 1 : 0),
    extraTurns: totals.extraTurns + (facts.extraTurn ? 1 : 0),
    multiTurn: totals.multiTurn + (facts.multiTurn ? 1 : 0),
  }
}

// Would adding a card with `facts` to a deck at `totals` break `target`? Only
// the allowances this card spends are checked: a deck already over its Game
// Changer cap must still be able to take a plain Forest, and fixing that breach
// is the owner's call, not auto-fill's. Bracket 1 takes no extra turns at all,
// matching bracketFlagFor's level-2 extra-turn flag.
export function breachesBracketTarget(target, totals, facts) {
  if (target == null || !facts) return false
  const lim = BRACKET_LIMITS[target]
  if (!lim) return false
  const t = totals || EMPTY_BRACKET_TOTALS
  if (facts.gc && t.gc + 1 > lim.gc) return true
  if (facts.pfm && t.pfm + 1 > lim.pfm) return true
  if (facts.mld && !lim.massLandDenial) return true
  if (facts.extraTurn) {
    if (target <= 1) return true
    if (!lim.multipleExtraTurns && (facts.multiTurn || t.multiTurn > 0 || t.extraTurns + 1 >= 2)) return true
  }
  return false
}

// Can every card in `factsList` be added, in order, without any of them
// breaching `target`? For a package that only makes sense whole (a combo's
// missing pieces), where checking each piece alone would let two Game
// Changers through a one-slot allowance.
export function fitsBracketTotals(target, totals, factsList = []) {
  let t = totals || EMPTY_BRACKET_TOTALS
  for (const facts of factsList) {
    if (breachesBracketTarget(target, t, facts)) return false
    t = addBracketFacts(t, facts)
  }
  return true
}

// Two-card combos a finished Auto Build must not keep for a Bracket 1–3
// target. `included` is Commander Spellbook's completed-combo list for the
// final deck; `removable` maps a card name to the deck row id THIS run added
// (the user's own cards and the commander are never removable). For each pair,
// one added piece is dropped, preferring a card that sits in several pairs so
// one removal breaks them all. A pair made only of cards the deck already had
// is returned in `kept`: breaking it would mean removing the owner's own card.
export function planTwoCardComboDrops({ included = [], removable = new Map() } = {}) {
  const keyOf = name => cardNameMatchKeys(name)[0] || ''
  const removableByKey = new Map()
  for (const [name, id] of removable) {
    for (const k of cardNameMatchKeys(name)) if (!removableByKey.has(k)) removableByKey.set(k, { name, id })
  }
  const lookup = name => {
    for (const k of cardNameMatchKeys(name)) if (removableByKey.has(k)) return removableByKey.get(k)
    return null
  }
  const pairs = []
  const seen = new Set()
  for (const combo of included || []) {
    const names = (combo?.uses || [])
      .map(u => u?.card?.name || u?.template?.name || '')
      .filter(Boolean)
    if (names.length !== 2) continue
    const pairKey = names.map(keyOf).sort().join('|')
    if (seen.has(pairKey)) continue
    seen.add(pairKey)
    pairs.push(names)
  }
  const pairCount = new Map()
  for (const names of pairs) for (const n of names) pairCount.set(keyOf(n), (pairCount.get(keyOf(n)) || 0) + 1)

  const dropped = new Map() // key → { name, id }
  const kept = []
  for (const names of pairs) {
    if (names.some(n => dropped.has(keyOf(n)))) continue
    const options = names.map(lookup).filter(Boolean)
    if (!options.length) { kept.push(names); continue }
    options.sort((a, b) => (pairCount.get(keyOf(b.name)) || 0) - (pairCount.get(keyOf(a.name)) || 0))
    const pick = options[0]
    dropped.set(keyOf(pick.name), pick)
  }
  return {
    dropIds: [...dropped.values()].map(d => d.id),
    droppedNames: [...dropped.values()].map(d => d.name),
    kept,
  }
}

// ── Budget cap ────────────────────────────────────────────────────────────────
// Does a card clear the user's max-price-per-card setting? The whole rule, in
// one place, because it is applied from four directions — the tile grids, the
// auto-fill exclude gate, the cut bench, and the three post-fill passes — and a
// disagreement between any two of them shows up as a deck that violates a limit
// the user set.
//
// `cheapest` is the cheapest English printing's price: a number, `null` for
// "looked it up, no price data", or `undefined` for "not looked up yet".
// `fallback` is the price of the printing we happen to hold locally, used only
// while the lookup is outstanding.
//
// Unknown price REJECTS. The cap is a limit the user set, not a preference to
// weigh, so the only safe answer to "I can't tell what this costs" is to leave
// it out — admitting it is how a €1 build ends up holding a €63 card. The cost
// of failing closed is slots, and the caller is expected to have resolved prices
// for its whole candidate pool first (and to report the shortfall when it
// hasn't). Returns true unconditionally when no cap is set.
export function passesPriceCap(cap, cheapest, fallback = null) {
  if (cap == null) return true
  const value = cheapest !== undefined ? cheapest : fallback
  if (value == null) return false
  return value <= cap
}

// ── Mana base analysis ────────────────────────────────────────────────────────
// Parse the colors a card can produce, and whether it's a (repeatable) mana
// source — used to count colored sources in the manabase step.

export const WUBRG = ['W', 'U', 'B', 'R', 'G']
const BASIC_SUBTYPE = { plains: 'W', island: 'U', swamp: 'B', mountain: 'R', forest: 'G' }

// A land that sacrifices itself to fetch a land of a named basic type is a
// source of every colour it can fetch — Karsten counts fetchlands exactly that
// way, and so does every manabase primer. Reading only "add" clauses missed
// them completely: they never say "add", so all ten fetchlands in a real
// five-colour build counted as ZERO coloured sources (a third of that
// manabase), which is what made every colour report "low" at once.
//
// Deliberately scoped to LANDS. Farseek and Path to Exile match the same
// wording and are emphatically not mana sources; they are filtered out before
// this by isManaSource, but keeping the rule land-only means it stays correct
// if that ever changes.
function fetchedColors(oracleText = '', typeLine = '') {
  const out = new Set()
  const t = String(typeLine).toLowerCase()
  if (!t.includes('land')) return out
  const o = String(oracleText).toLowerCase()
  if (!/sacrifice this land|sacrifice \w+( \w+)?: search|, sacrifice/.test(o)) return out
  const search = o.match(/search your library for (?:an?|any number of) ([^.]*?) card/)
  if (!search) return out
  const what = search[1]
  // "a basic land card" (Evolving Wilds, Fabled Passage, Prismatic Vista) can
  // get whichever basics the deck runs — credit all five. Only the commander's
  // colours are ever displayed, so this can't invent a colour the deck cares
  // about.
  if (/\bbasic\b/.test(what) && !Object.keys(BASIC_SUBTYPE).some(sub => what.includes(sub))) {
    WUBRG.forEach(c => out.add(c))
    return out
  }
  for (const [sub, col] of Object.entries(BASIC_SUBTYPE)) {
    if (what.includes(sub)) out.add(col)
  }
  return out
}

// Colors a card can add. Basic land subtypes count; "add … any color/type"
// counts as all five; a fetchland counts for what it fetches; otherwise we scan
// each "add" clause for mana symbols (incl. hybrid pips like {W/U}). Returns a
// Set of WUBRG letters.
export function producedColors(oracleText = '', typeLine = '') {
  const out = new Set()
  const t = String(typeLine).toLowerCase()
  for (const [sub, col] of Object.entries(BASIC_SUBTYPE)) {
    if (t.includes(sub)) out.add(col)
  }
  const clauses = String(oracleText).toLowerCase().split(/[.\n;]/).filter(c => c.includes('add'))
  for (const clause of clauses) {
    if (/\bany (color|type)\b/.test(clause)) { WUBRG.forEach(c => out.add(c)); continue }
    for (const c of WUBRG) {
      if (new RegExp(`\\{[^}]*${c.toLowerCase()}[^}]*\\}`).test(clause)) out.add(c)
    }
  }
  for (const c of fetchedColors(oracleText, typeLine)) out.add(c)
  return out
}

// A repeatable mana source: any land, or a permanent with a "{T}: Add …"
// ability (mana rocks / dorks). One-shot rituals (no {T}) are excluded.
export function isManaSource(oracleText = '', typeLine = '') {
  if (String(typeLine).toLowerCase().includes('land')) return true
  return /\{t\}[^.]*\badd\b/.test(String(oracleText).toLowerCase())
}

// Per-color source count for a set of deck cards (each { sfCard?, type_line?,
// oracle_text?, qty? }). Counts a card toward a color when it's a mana source
// that can produce that color. Returns a map { W, U, B, R, G } (+ total lands).
export function countManaSources(cards, sfMapOrGetter) {
  const counts = { W: 0, U: 0, B: 0, R: 0, G: 0 }
  let lands = 0
  const getSf = typeof sfMapOrGetter === 'function'
    ? sfMapOrGetter
    : (c) => (sfMapOrGetter || {})[c?.scryfall_id] || null
  for (const c of cards || []) {
    const sf = getSf(c)
    // Face-aware: a spell//land MDFC or a transforming land taps for mana and
    // plays as a land off its back face, which the front-face-only type/oracle
    // would miss entirely.
    const oracle = faceOracleText(sf, c)
    const typeLine = faceTypeLine(sf, c)
    const qty = c?.qty || 1
    if (typeLine.toLowerCase().includes('land')) lands += qty
    if (!isManaSource(oracle, typeLine)) continue
    for (const col of producedColors(oracle, typeLine)) counts[col] += qty
  }
  return { ...counts, lands }
}

// ── Karsten colored-source requirements ───────────────────────────────────────
// From Frank Karsten's "How Many Sources Do You Need to Consistently Cast Your
// Spells? A 2022 Update" (TCGplayer Infinite), 99-card Commander column —
// assumes ~41 lands, the Commander free mulligan + opening draw, and ~90%
// on-curve castability. KARSTEN_99[pips][cmc] = colored sources of one color
// the deck should run to cast a spell with that many pips on curve.
const KARSTEN_99 = {
  1: { 1: 19, 2: 19, 3: 18, 4: 16, 5: 15, 6: 14 },
  2: { 2: 30, 3: 28, 4: 26, 5: 23, 6: 22, 7: 20 },
  3: { 3: 36, 4: 33, 5: 30, 6: 28, 7: 26 },
  4: { 4: 39, 5: 36 },
}

// Sources needed for `pips` pips of one color on a spell of mana value `cmc`.
// CMC clamps into the table's range (cheaper spells can't have that many pips;
// pricier ones keep the last row's requirement). 5+ pips reuse the 4-pip row.
export function karstenSourcesNeeded(pips, cmc) {
  const row = KARSTEN_99[Math.min(4, Math.max(1, pips))]
  const turns = Object.keys(row).map(Number)
  const t = Math.min(Math.max(Math.round(cmc || 0), Math.min(...turns)), Math.max(...turns))
  return row[t]
}

// Per-color source targets for a deck: Karsten's method — the deck's most
// demanding spell of each color sets that color's requirement. Only strict
// single-color pips count ({W}); hybrid ({W/U}, {2/W}) and Phyrexian ({W/P})
// pips are payable another way and set no hard requirement. Lands are skipped;
// the commander is included (cards array decides). Returns
// { W: { needed, pips, cmc, card }, … } for colors with at least one pip.
export function karstenColorRequirements(cards, sfMapOrGetter) {
  const getSf = typeof sfMapOrGetter === 'function'
    ? sfMapOrGetter
    : (c) => (sfMapOrGetter || {})[c?.scryfall_id] || null
  const out = {}
  for (const c of cards || []) {
    const sf = getSf(c)
    const typeLine = (sf?.type_line || c?.type_line || '').toLowerCase()
    if (typeLine.includes('land')) continue
    const cost = sf?.mana_cost || c?.mana_cost || ''
    const cmc = sf?.cmc ?? c?.cmc ?? 0
    const pipCounts = {}
    for (const sym of String(cost).match(/\{[^}]+\}/g) || []) {
      const inner = sym.slice(1, -1).toUpperCase()
      if (WUBRG.includes(inner)) pipCounts[inner] = (pipCounts[inner] || 0) + 1
    }
    for (const [col, pips] of Object.entries(pipCounts)) {
      const needed = karstenSourcesNeeded(pips, cmc)
      if (!out[col] || needed > out[col].needed) {
        out[col] = { needed, pips, cmc, card: c?.name || sf?.name || '' }
      }
    }
  }
  return out
}

// ── Basic land split ──────────────────────────────────────────────────────────
// We don't want the Lands step to fill all ~37 slots with nonbasic/utility
// lands. Instead the player adds owned nonbasics up to a target, and basics top
// the manabase up to the land count automatically on finish — split across the
// commander's colors by the deck's actual colored-pip demand.

export const BASIC_LAND_BY_COLOR = { W: 'Plains', U: 'Island', B: 'Swamp', R: 'Mountain', G: 'Forest' }

// Rough basic-land count by number of colors in the identity — the rest of the
// manabase is nonbasic fixing. Grounded in common Commander manabase guidance:
// mono decks run mostly basics, and each extra color trades basics for duals /
// fetches / fixing. Used only to suggest the nonbasic target in the Lands step;
// the actual auto-fill tops the deck up to its land target regardless.
export function recommendedBasicCount(numColors) {
  switch (numColors) {
    case 0: return 0  // colorless — Wastes / utility lands, no basics auto-added
    case 1: return 28
    case 2: return 13
    case 3: return 9
    case 4: return 5
    default: return 3 // 5-color
  }
}

// Colored pip demand across the deck's nonland cards (mana symbols in each cost;
// a hybrid pip counts toward each half). Returns { W, U, B, R, G }.
export function countColorPips(cards, sfMapOrGetter) {
  const counts = { W: 0, U: 0, B: 0, R: 0, G: 0 }
  const getSf = typeof sfMapOrGetter === 'function'
    ? sfMapOrGetter
    : (c) => (sfMapOrGetter || {})[c?.scryfall_id] || null
  for (const c of cards || []) {
    if (c?.is_commander) continue
    const sf = getSf(c)
    const type = (sf?.type_line || c?.type_line || '').toLowerCase()
    if (type.includes('land')) continue
    const cost = sf?.mana_cost || c?.mana_cost || ''
    const qty = c?.qty || 1
    for (const sym of String(cost).match(/\{[^}]+\}/g) || []) {
      for (const col of WUBRG) if (sym.includes(col)) counts[col] += qty
    }
  }
  return counts
}

// Plan the basic lands to ADD so total lands reach the land target. Two-phase
// split across the commander's colors: first close Karsten source shortfalls
// (each basic is +1 source of its color, so basics go greedily to the color
// furthest below its per-deck target), then distribute what's left by pip
// demand (even split when there's no pip data). Purely additive and
// idempotent: re-running once the target is met adds nothing. Returns
// { counts: { Forest: n, … }, total } (names → copies to add).
export function planBasicLands({ deckCards = [], sfMap = {}, colors = [], landTarget = 37 } = {}) {
  const ids = (colors || []).filter(c => WUBRG.includes(c))
  if (!ids.length) return { counts: {}, total: 0 }

  const getSf = (c) => sfMap[c?.scryfall_id] || null
  let lands = 0
  for (const c of deckCards) {
    if (c?.is_commander) continue
    const sf = getSf(c)
    const type = (sf?.type_line || c?.type_line || '').toLowerCase()
    if (type.includes('land')) lands += (c?.qty || 1)
  }
  const needed = Math.max(0, landTarget - lands)
  if (!needed) return { counts: {}, total: 0 }

  const alloc = Object.fromEntries(ids.map(col => [col, 0]))
  let left = needed

  // Phase 1 — Karsten shortfalls. Greedy by largest remaining shortfall (ties
  // resolve in commander-color order), decrementing as we go since each added
  // basic is itself a source.
  const reqs = karstenColorRequirements(deckCards, sfMap)
  const sources = countManaSources(deckCards, sfMap)
  const shortfall = {}
  for (const col of ids) {
    shortfall[col] = Math.max(0, (reqs[col]?.needed || 0) - (sources[col] || 0))
  }
  while (left > 0) {
    let best = null
    for (const col of ids) {
      if (shortfall[col] > 0 && (best == null || shortfall[col] > shortfall[best])) best = col
    }
    if (best == null) break
    alloc[best]++
    shortfall[best]--
    left--
  }

  // Phase 2 — pip-weighted largest-remainder apportionment for the rest, so
  // the counts sum to exactly `needed`.
  if (left > 0) {
    const pips = countColorPips(deckCards, sfMap)
    let weights = ids.map(col => pips[col])
    let sum = weights.reduce((a, b) => a + b, 0)
    if (sum <= 0) { weights = ids.map(() => 1); sum = ids.length } // no pip data → even

    const slots = ids.map((col, i) => {
      const exact = (left * weights[i]) / sum
      const n = Math.floor(exact)
      return { col, n, frac: exact - n }
    })
    let remainder = left - slots.reduce((a, s) => a + s.n, 0)
    slots.sort((a, b) => b.frac - a.frac)
    for (let i = 0; i < slots.length && remainder > 0; i++, remainder--) slots[i].n++
    for (const s of slots) alloc[s.col] += s.n
  }

  const counts = {}
  for (const col of ids) if (alloc[col] > 0) counts[BASIC_LAND_BY_COLOR[col]] = alloc[col]
  return { counts, total: needed }
}

// Basics to add when auto-fill finishes: planBasicLands's Karsten/pip color
// split, but capped to the deck's open slots so the deck lands at exactly
// deckSize. Without the cap a DFC/MDFC land (e.g. Treasure Map // Treasure Cove)
// can be typed as a land in the candidate pool that picked it yet as a nonland
// in the freshly-added row's type_line — the "landTarget − lands" math then
// over-counts the basics needed and the deck finishes at 101. Re-running with a
// reduced target keeps the shortfall-first split while pinning the total to the
// open slots. `openSlots` clamps to ≥ 0. Returns { counts, total }.
export function basicsForAutoFill({ deckCards = [], sfMap = {}, colors = [], landTarget = 37, openSlots = 0 } = {}) {
  const slots = Math.max(0, openSlots)
  const planned = planBasicLands({ deckCards, sfMap, colors, landTarget })
  if (planned.total <= slots) return planned
  return planBasicLands({ deckCards, sfMap, colors, landTarget: landTarget - planned.total + slots })
}

/**
 * Why auto-fill cannot reach the target deck size.
 *
 * "The deck will be short" on its own is barely better than the silence this
 * replaces: an empty collection, a commander we hold no data for, and a budget
 * that rejects every candidate are indistinguishable from the outside, and each
 * one has a different fix. This walks the candidate pools the chosen source
 * would draw from and names which of the three it is.
 *
 * The budget/bracket gates are passed in as predicates rather than reused from
 * the caller's own exclude function on purpose: that one also rejects cards
 * already in the deck, which is not a filter problem, and counting those would
 * report a number of "ruled out" cards that is simply untrue.
 *
 * Returns { pool, byBudget, byBracket, filtered, cause }, where `pool` is the
 * distinct candidates the source could have offered.
 */
export function describeAutoFillShortfall({
  roles = [],
  owned = false,                    // true when filling from binders only
  upgradesFor = () => [],           // role → its suggestion list (deep)
  isOverBudget = () => false,
  isOverBracket = () => false,
  budgetLabel = null,               // e.g. "≤ €5" — omitted when no cap is set
  budgetPhrase = null,              // the whole budget phrase, overriding budgetLabel's "your ≤ €5 per-card budget"
  bracketLabel = null,              // e.g. "Bracket 2"
} = {}) {
  const seen = new Set()
  let pool = 0
  let byBudget = 0
  let byBracket = 0

  for (const role of roles) {
    const candidates = owned
      ? (role?.ownedCandidates || [])
      : [...(role?.ownedCandidates || []), ...(upgradesFor(role) || [])]
    for (const cand of candidates) {
      const key = (cand?.name || '').toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      pool++
      // Budget first and exclusively: a card over both gates is one card the
      // user cannot have, not two, and double-counting inflates the total.
      if (isOverBudget(cand)) byBudget++
      else if (isOverBracket(cand)) byBracket++
    }
  }

  const filtered = byBudget + byBracket
  let cause
  if (pool === 0) {
    cause = owned
      ? 'You have no cards in your collection to draw from — pick “the best cards” above, or add cards to a binder first.'
      : 'We have no recommendation data for this commander yet.'
  } else if (filtered > 0) {
    const gates = [
      byBudget > 0 && (budgetPhrase || (budgetLabel && `your ${budgetLabel} per-card budget`)),
      byBracket > 0 && bracketLabel && `the ${bracketLabel} limit`,
    ].filter(Boolean)
    const by = gates.length ? gates.join(' and ') : 'your filters'
    const widen = gates.length > 1 ? 'either' : 'it'
    cause = `${filtered} candidate${filtered === 1 ? ' is' : 's are'} ruled out by ${by} — widening ${widen} will find more.`
  } else {
    cause = owned
      ? 'Everything else you own is already in this deck or outside its colours.'
      : 'Everything we can suggest for this commander is already in this deck.'
  }

  return { pool, byBudget, byBracket, filtered, cause }
}

// True for a basic land by name (used to keep basics out of the nonbasic step).
// Re-exported from basicLands.js so the assistant shares the canonical set —
// including Wastes and Snow-Covered variants, which a local 5-color set once
// missed (auto-fill would add Wastes as a "nonbasic" fixer in any identity).
export { isBasicLandName }

// ── Cut helper ────────────────────────────────────────────────────────────────
// Rank deck cards by how cuttable they are (most-cuttable first) to help trim an
// over-100 deck.
//
// There was a mode switch here — Balanced / Least played / Trim excess — and it
// was deleted rather than defaulted, because the three were never three
// philosophies. They were one formula at three weight settings: Least-played was
// Balanced with the redundancy term zeroed, Trim-excess was Balanced with it
// tripled. Balanced was a strict superset of both, so nothing is expressible now
// that wasn't before, and the two post-fill passes had already hardcoded
// 'balanced' — only the advisory list ever saw the other two.
//
// Asking the user to pick a weighting was also asking them to have a theory
// about cutting. The per-card Keep lock is the steering mechanism instead: it's
// direct, it's visible in the kept strip, and it needs no theory.

// Cut order is TIERED, not one blended score. The rule the tiers encode:
// suggest completely bad cards first, and only then the worst cards from
// categories that are overfilled.
//
// Blending those into one number gets the order wrong in both directions. Role
// overage used to be worth `roleOver × 12`, so three extra copies could push a
// card the crowd plays 90% of the time above one it plays 10% of the time —
// recommending you cut a staple to fix a category count while a genuinely weak
// card sits untouched. Tiers state the priority directly and need no weight to
// balance against the others.
export const CUT_TIER = {
  BENCHED: 0,    // something better for this exact role is sitting unplayed
  EXCESS: 1,     // its category is over target, and it's among that category's worst
  TRIM: 2,       // nothing wrong with it; the deck is simply over 100
  PROTECTED: 3,  // cut only when nothing else is left — see cutProtection
}

// The 0-100 quality figure the cut ranks on: `strength` when a caller supplied
// one (the fill's own score for this card), else raw EDHREC inclusion — with an
// unlisted card reading as 0, since the crowd genuinely never plays it.
//
// One function because two places need it, and when they each spelled it out
// they didn't agree: the bench test compared RAW strength while the score
// compared a 0-100 clamped one, so a card scoring 118 was "18 better than
// anything" to the bench and "the same as 100" to the ranking. Everything is
// clamped now, including the bench's own side of the comparison.
const CUT_STRENGTH_MAX = 100
function clampStrength(v) {
  return Math.max(0, Math.min(CUT_STRENGTH_MAX, v || 0))
}
function cutStrength(c) {
  return clampStrength(c?.strength != null ? c.strength : (c?.hasData ? c.inclusion : 0))
}

// Short human reason a card is suggested for the cut. The tier IS the reason for
// the first two, which is the point of tiering: the explanation and the ordering
// can no longer disagree. Only TRIM has to guess at a description, because by
// definition nothing specific is wrong with the card.
function cutReason(c) {
  if (c.tier === CUT_TIER.BENCHED) return 'better available'
  if (c.tier === CUT_TIER.EXCESS) return c.excessLabel || `extra ${c.role}`
  if (c.hasData && c.inclusion < 30) return 'rarely played'
  if ((c.cmc || 0) >= 5) return 'high CMC'
  if (!c.hasData) return 'off-meta'
  return 'trim'
}

/**
 * Rank cut candidates most-cuttable first.
 * @param {Array} candidates each { id, name, role, cmc, inclusion, hasData, strength }
 *   - strength:  how good the card is FOR THIS DECK, on recRank's 0-100 scale —
 *     the same number the fill used to pick it, so the two halves of the
 *     assistant can't disagree about a card. Falls back to `inclusion`.
 *   - inclusion: EDHREC inclusion % (0 when unknown). Display only once
 *     `strength` is supplied; it's the "12%" on the card row.
 *   - hasData:   whether EDHREC lists the card for this commander at all. A card
 *     that's off-meta / not on the commander's page is genuinely run by ≈0% of
 *     tracked decks, so it is treated as most-cuttable.
 *   - tier:      CUT_TIER, assigned by analyzeCut (which knows the bench and the
 *     per-category overage). Absent → TRIM, i.e. rank on the score alone.
 * @returns {Array} new array sorted most-cuttable first, each with `reason`.
 */
// Cards the rest of the assistant refuses to cut, so the advisory cut list
// stops recommending what the automated passes protect:
//
//   • repeatable mana sources — runEnginePass excludes these outright, and
//     goldfish measured why: letting it cut rocks to fit enablers dropped
//     commander-by-T5 71.3% -> 68.4% and raised mana screw 7.0% -> 9.8%.
//   • enablers the commander actually needs — the whole point of the engine
//     pass is putting those IN; recommending them for the cut undoes it.
//   • pieces of a combo the deck has completed — cutting one leaves the other
//     as a dead card. runComboPass already locks these; this matches it.
//
// Applied as a TIER, not a weight: protected cards sort after everything else
// and are cut only when nothing unprotected is left. A tier needs no invented
// constant, and it keeps them cuttable for a deck that is genuinely over.
export function cutProtection(c) {
  if (c?.isManaSource) return 'mana source'
  if (c?.neededEnabler) return `${c.neededEnabler} the commander needs`
  if (c?.isComboPiece) return 'combo piece'
  return null
}

export function rankCutCandidates(candidates) {
  const scored = (candidates || []).map(c => {
    // Strength → cuttability. `strength` is recRank-scaled (EDHREC inclusion, or
    // a recommander pick's scaled score, plus the ranking signals the fill
    // applies), so a card the fill chose deliberately no longer reads as
    // worthless here just because the crowd hasn't found it. Without it we fall
    // back to raw inclusion, which is what the harness and unit tests supply.
    const strength = cutStrength(c)
    const cmcCut = Math.min(10, c.cmc || 0) * 4 // 0..40
    // Role overage is NOT in here any more — it's CUT_TIER.EXCESS. What's left
    // is "how bad is this card", used to order within a tier.
    const score = (100 - strength) * 0.6 + cmcCut * 0.4
    const tier = cutProtection(c) ? CUT_TIER.PROTECTED : (c.tier ?? CUT_TIER.TRIM)
    return { ...c, score, tier }
  })
  scored.sort((a, b) =>
    (a.tier - b.tier) ||
    (b.score - a.score) ||
    ((a.inclusion || 0) - (b.inclusion || 0)) ||
    ((b.cmc || 0) - (a.cmc || 0)) ||
    String(a.name || '').localeCompare(String(b.name || '')),
  )
  return scored.map(c => ({ ...c, reason: cutReason(c), protectedAs: cutProtection(c) }))
}

// ── Auto-fill ─────────────────────────────────────────────────────────────────
// One-click fill: pick the top candidates for every role's remaining gap. Pure
// planning only — the caller adds the picks (and the basics). Two sources:
//   'owned'        — binder-placed candidates only, in their given order.
//   'recommended'  — ownership-blind: each role's owned candidates and unowned
//                    suggestions (`spec.upgrades` / `landUpgrades`) are merged
//                    and re-ranked purely by recommendation strength (EDHREC
//                    inclusion %, or recommander score for score-only picks),
//                    so the deck is "what the data says", not "what I own".
// Slot math: whatever the deck still needs to reach `deckSize` is split into a
// lands reserve (filled here with nonbasics up to `nonbasicTarget`, the rest
// left for basics) and a nonland budget spent role-by-role in template order.
// `exclude` injects the caller's live filters (already added, over budget,
// over the target bracket). Each name is picked at most once (singleton).
//
// Returns [{ role, cand, owned }] in add order.
// Recommendation strength of an upgrade/candidate: EDHREC inclusion % or the
// scaled recommander score, whichever is higher. Shared by auto-fill ranking
// and selectUpgrades' blended sort.
//
// The recommander score (0-1 model output) is NOT an inclusion rate — at a
// full ×100 scale its co-occurrence picks (routinely 0.7+) buried genuine
// EDHREC staples sitting at 20-50% inclusion and auto-fill skewed heavily
// off-meta. ×RECOMMANDER_RANK_SCALE caps its reach: a perfect score ties a
// solidly-played card, but consensus staples above that always win.
//
// 60 was still too generous, because the scale was doing two jobs at once:
// making off-meta picks *visible* and ranking them *honestly*. It can't do
// both — at 60 a routine 0.5 score outranked a 25%-inclusion staple and
// surfaced sixth under a "best overall" heading. `noveltyFloor` owns visibility
// now (it reserves slots outright), so this is free to be an honest strength
// estimate: a middling co-occurrence pick sits below anything real decks play.
export const RECOMMANDER_RANK_SCALE = 35
export function recRank(c) {
  return Math.max(c?.edhrecInclusion || 0, Math.round((c?.score || 0) * RECOMMANDER_RANK_SCALE))
}

// ── Upgrade pool sizing ───────────────────────────────────────────────────────
// Two caps, deliberately different:
//   • display  — how many suggestion tiles a role shows on screen (small).
//   • retained — how many candidates each role KEEPS in the plan. Kept much
//     deeper than the display cap so that budget / bracket / owned filters
//     applied downstream (and auto-fill's exclude gate) still have candidates
//     left under harsh filters — a €1 budget can knock out most of a shallow
//     pool and starve auto-fill short of 100. Bounded so a huge EDHREC page
//     doesn't bloat state.
export function upgradeDisplayLimit(gap = 0) {
  return Math.max(24, (gap || 0) + 8)
}
export function upgradePoolDepth(gap = 0) {
  return Math.min(150, Math.max(75, (gap || 0) * 4 + 20))
}

// ── Curve-aware ranking ───────────────────────────────────────────────────────
// How well a card's mana value fits what the deck's curve NEEDS (lower = better
// fit): a deck already running pricier than target wants cheaper cards first,
// a cheap deck has room for a bomb, an on-curve deck prefers cards near target.
export function curveFitKey(cmc, curveStatus = 'on', targetCmc = 3) {
  const c = cmc ?? 0
  if (curveStatus === 'high') return c        // too pricey → cheaper first
  if (curveStatus === 'low') return -c        // too cheap → pricier first
  return Math.abs(c - (targetCmc ?? 3))       // on curve → nearest target first
}

// Auto-fill candidate comparator. Recommendation strength dominates — but it's
// BUCKETED (RANK_BUCKET-wide bands), so curve fit only reorders cards of
// *similar* quality and never demotes a clearly stronger card for a cheaper
// weaker one. With no curve target it collapses to the plain rank→cmc→name order
// (behavior unchanged). This is how the deck trends toward its target curve
// while still recommending the good cards.
//
// Exported because three places need "close enough in rank to be the same card"
// to mean the same thing: this comparator, the experimental one that replaced
// it, and the cut helper's bench test. If they disagreed, the assistant could
// call two cards a tie when picking and a clear upgrade when cutting.
export const RANK_BUCKET = 6
function bestRankBucket(cand) {
  return Math.round(recRank(cand) / RANK_BUCKET)
}
function rankComparator(targetCmc, curveStatus) {
  if (targetCmc == null) {
    return (a, b) =>
      (recRank(b.cand) - recRank(a.cand)) ||
      ((a.cand.cmc ?? 0) - (b.cand.cmc ?? 0)) ||
      String(a.cand.name || '').localeCompare(b.cand.name || '')
  }
  return (a, b) =>
    (bestRankBucket(b.cand) - bestRankBucket(a.cand)) ||
    (curveFitKey(a.cand.cmc, curveStatus, targetCmc) - curveFitKey(b.cand.cmc, curveStatus, targetCmc)) ||
    (recRank(b.cand) - recRank(a.cand)) ||
    String(a.cand.name || '').localeCompare(b.cand.name || '')
}

// Ownership-blind recommendation pool used by both "Top recommendations"
// auto-fill and the Build Assistant's best-overall card section. Keeping this
// merge + sort in one helper prevents the visible ranking from drifting away
// from the cards auto-fill would choose.
// `comparator` lets a caller swap in a different ranking (the experimental
// assistant injects one built from its own scoring signals). Omitted, it is the
// shipped rankComparator — so every existing call site is unchanged.
export function rankOverallRecommendations({
  ownedCandidates = [],
  upgrades = [],
  targetCmc = null,
  curveStatus = 'on',
  comparator = null,
} = {}) {
  return [
    ...ownedCandidates.map(cand => ({ cand, owned: true })),
    ...upgrades.map(cand => ({ cand, owned: false })),
  ].sort(comparator || rankComparator(targetCmc, curveStatus))
}

export function planAutoFill({
  roles = [],              // plan.roles: [{ role, target, ownedCandidates, upgrades? }]
  liveCounts,              // Map role → current count (countByRole)
  totalCards = 0,          // current deck size incl. commander
  deckSize = COMMANDER_DECK_SIZE,
  landsTarget = 0,
  currentLands = 0,
  nonbasicTarget = 0,
  currentNonbasicLands = 0,
  landCandidates = [],     // nonbasic owned land candidates, fixers first
  landUpgrades = [],       // unowned land suggestions (used with source 'recommended')
  source = 'owned',        // 'owned' | 'recommended'
  targetCmc = null,        // target avg mana value; null = curve not considered
  curveStatus = 'on',      // 'high' | 'on' | 'low' — deck's current curve vs target
  exclude = () => false,
  comparator = null,       // optional ranking override (see rankOverallRecommendations)
  // Optional per-role ranking: `comparatorFor(role)` returns the comparator to
  // use for that role's pool. Lets a caller apply a signal to some roles and not
  // others — you want on-theme cards in Synergy, but the BEST removal in
  // Removal regardless of theme. Falls back to `comparator` when absent, and
  // the spillover pass always uses the global one (its pool spans every role).
  comparatorFor = null,
  // Reserve a few slots for off-meta picks BEFORE the roles are filled.
  // Without this they never land: a recommander pick scores ~30 while EDHREC
  // staples sit at 40-90, so against a full commander page every slot goes to
  // the crowd's choice and the deck contains nothing you haven't seen. The
  // ceiling in the exclude gate stops them taking over; this stops them
  // vanishing. Both are needed — novelty wants a band, not a maximum.
  noveltyFloor = 0,
  isNovel = () => false,
} = {}) {
  const picks = []
  const taken = new Set()
  const slotsLeft = Math.max(0, deckSize - totalCards)
  if (!slotsLeft) return picks

  const landsReserve = Math.min(slotsLeft, Math.max(0, landsTarget - currentLands))
  let nonlandBudget = slotsLeft - landsReserve
  const cmp = comparator || rankComparator(targetCmc, curveStatus)

  // Pool for a role under the chosen source: tagged { cand, owned } entries.
  // The owned-only pool keeps its incoming (inclusion) order unless a curve
  // target is set, in which case it's re-ranked curve-aware like the blended
  // pool — so "complete from binders" respects the curve too.
  // A null from comparatorFor means "leave this role's pool in the order the
  // caller gave it". That matters for Lands: the caller sorts them fixers-first
  // by which colours the deck is actually short of, and re-ranking them by card
  // quality throws that away. Measured, doing so cost 0.12 colours per land and
  // raised simulated colour screw by ~2 points.
  const cmpFor = role => (comparatorFor ? comparatorFor(role) : cmp)
  const poolFor = (owned, upgrades, role) => {
    const roleCmp = cmpFor(role)
    if (source !== 'recommended') {
      const pool = (owned || []).map(cand => ({ cand, owned: true }))
      if (comparatorFor && !roleCmp) return pool
      return targetCmc == null && !comparatorFor ? pool : pool.sort(roleCmp || cmp)
    }
    return rankOverallRecommendations({
      ownedCandidates: owned,
      upgrades,
      targetCmc,
      curveStatus,
      comparator: comparatorFor ? (roleCmp || cmp) : comparator,
    })
  }

  // Take up to `need` picks from `pool`, honoring the shared name/exclude
  // gates. Returns how many were taken. Entries may carry their own role
  // (spillover pool); `role` is the fallback.
  //
  // `exclude` receives the role being filled and the picks made so far in this
  // run, so a caller can express constraints that depend on the shape of the
  // build (e.g. "at most four cards at 6+ mana value") rather than only on the
  // candidate in isolation. Existing callers take one argument and ignore it.
  const takeFrom = (pool, need, role) => {
    let n = 0
    for (const entry of pool) {
      if (n >= need) break
      const key = (entry.cand?.name || '').toLowerCase()
      const forRole = entry.role || role
      if (!key || taken.has(key) || isBasicLandName(key) || exclude(entry.cand, { role: forRole, picks })) continue
      taken.add(key)
      picks.push({ role: forRole, cand: entry.cand, owned: entry.owned })
      n++
    }
    return n
  }

  // Novelty reserve, taken first so it survives the roles filling up.
  if (noveltyFloor > 0 && nonlandBudget > 0) {
    const novelPool = []
    for (const spec of roles) {
      if (spec.role === ROLE_LANDS) continue
      for (const entry of poolFor(spec.ownedCandidates, spec.upgrades, spec.role)) {
        if (isNovel(entry.cand)) novelPool.push({ ...entry, role: spec.role })
      }
    }
    novelPool.sort(cmp)
    nonlandBudget -= takeFrom(novelPool, Math.min(noveltyFloor, nonlandBudget))
  }

  for (const spec of roles) {
    if (spec.role === ROLE_LANDS) continue
    const need = Math.min(
      Math.max(0, (spec.target || 0) - (liveCounts?.get?.(spec.role) || 0)),
      nonlandBudget,
    )
    if (need <= 0) continue
    nonlandBudget -= takeFrom(poolFor(spec.ownedCandidates, spec.upgrades, spec.role), need, spec.role)
  }

  // Spillover: role quotas are ideals, not hard walls. When a role's pool ran
  // dry (or a role had no gap left to justify its pool), the remaining nonland
  // budget is spent on the best-ranked candidates left in ANY role's pool —
  // otherwise every starved role leaves permanent holes and the build lands
  // short of `deckSize` even though fitting cards exist elsewhere.
  if (nonlandBudget > 0) {
    const spill = []
    for (const spec of roles) {
      if (spec.role === ROLE_LANDS) continue
      for (const entry of poolFor(spec.ownedCandidates, spec.upgrades, spec.role)) {
        spill.push({ ...entry, role: spec.role })
      }
    }
    spill.sort(cmp)
    takeFrom(spill, nonlandBudget)
  }

  const landNeed = Math.min(Math.max(0, nonbasicTarget - currentNonbasicLands), landsReserve)
  if (landNeed > 0) takeFrom(poolFor(landCandidates, landUpgrades, ROLE_LANDS), landNeed, ROLE_LANDS)

  return picks
}

// ── Buy the gap ───────────────────────────────────────────────────────────────
// Every copy the deck holds, sorted into three piles: `free` (in a usable
// binder), `elsewhere` (owned but allocated to another deck or in a skipped
// binder — moving it is an alternative to buying) and `missing` (not owned).
// Counted per copy and per name (a deck can hold several printings of one
// name), basics included: a deck that wants 12 Forests with 4 in your binders
// reads as 4 free and 8 to get.
// `stock` is binderStockByName's map. Returns
//   rows      [{ name, need, free, elsewhere, missing, basic }] by name
//   toBuy     nonbasic [{ name, qty }] with qty = copies missing
//   elsewhere nonbasic [{ name, qty }] with qty = copies owned elsewhere
//   basics    the basic-land rows (kept out of toBuy so the copied buy list and
//             TCGplayer link stay about real purchases)
//   totals    { need, free, elsewhere, missing } over every copy, basics included
export function buildBuyList(deckCards, stock) {
  const byName = new Map()
  for (const dc of deckCards || []) {
    const name = dc?.name
    if (!name) continue
    const keys = cardNameMatchKeys(name)
    const key = keys[0]
    const prev = byName.get(key)
    if (prev) { prev.need += dc.qty || 1; continue }
    byName.set(key, { name, keys, need: dc.qty || 1 })
  }
  const rows = []
  const totals = { need: 0, free: 0, elsewhere: 0, missing: 0 }
  for (const { name, keys, need } of byName.values()) {
    const s = keys.map(k => stock?.get?.(k)).find(Boolean) || { free: 0, other: 0 }
    const free = Math.min(need, s.free)
    const elsewhere = Math.min(need - free, s.other)
    const missing = need - free - elsewhere
    rows.push({ name, need, free, elsewhere, missing, basic: isBasicLandName(name) })
    totals.need += need
    totals.free += free
    totals.elsewhere += elsewhere
    totals.missing += missing
  }
  rows.sort((a, b) => a.name.localeCompare(b.name))
  return {
    rows,
    toBuy: rows.filter(r => !r.basic && r.missing > 0).map(r => ({ name: r.name, qty: r.missing })),
    elsewhere: rows.filter(r => !r.basic && r.elsewhere > 0).map(r => ({ name: r.name, qty: r.elsewhere })),
    basics: rows.filter(r => r.basic),
    totals,
  }
}

// Plain-text buy list ("1 Sol Ring" lines) — the format every deck site's mass
// entry / import accepts.
export function buyListText(items) {
  return (items || []).map(m => `${m.qty} ${m.name}`).join('\n')
}

// TCGplayer Mass Entry deep link. DFC names are sent as the front face only —
// mass entry doesn't match "Front // Back".
export function tcgplayerMassEntryUrl(items) {
  if (!items?.length) return null
  const list = items
    .map(m => `${m.qty} ${String(m.name).split('//')[0].trim()}`)
    .join('||')
  return `https://www.tcgplayer.com/massentry?c=${encodeURIComponent(list)}`
}

// ── Cut-to-100 analysis ───────────────────────────────────────────────────────
// When the deck is over `deckSize`, rank every eligible card by cuttability
// (via rankCutCandidates) and recommend exactly the overage. Protections: the
// commander is never a candidate, locked ids are excluded, and lands are only
// eligible when the manabase is above its target — and then only the worst
// `landOver` nonbasics, so trimming never breaks the mana base. Pure; the
// component wraps this in a useMemo. `roleOf(dc)` resolves a deck card's coarse
// role (injected so the component can share its plan-aware classifier);
// `inclusionOf(name)` returns EDHREC inclusion % (0 when unknown).
//
// Everything the ranking needs beyond the deck rows is INJECTED rather than
// imported: `strengthOf` reaches the fill's own scoring, which lives in
// buildAssistExperimental — and that module already imports recRank from this
// one, so importing back would be a cycle. Injection also keeps this function
// pure and lets the harness and unit tests run the cheap inclusion-only path.
export function analyzeCut({
  plan, deckCards = [], sfMap = {}, totalCards = 0,
  lockedIds = new Set(), roleOf, inclusionOf,
  // (dc) => how good this card is for this deck, on recRank's 0-100 scale — the
  // same number the fill ranked it by. Omitted, cuttability falls back to raw
  // EDHREC inclusion, exactly as before.
  strengthOf = null,
  // (role) => [{ name, strength }] strongest first — the cards for `role` that
  // are available and NOT in the deck. A deck card clearly weaker than an
  // available replacement is bad in a way that has nothing to do with category
  // counts, which is what makes it tier 0. It is a LIST because each replacement
  // can be spent only once; see assignCutTiers. Omitted, no card is benched.
  benchFor = null,
  // Extra overfilled categories beyond the roles — [{ label, over, includes }].
  // Checked BEFORE the role categories, so a card that is one of too many
  // six-drops is labelled that way rather than as one Ramp card too many.
  //
  // Nothing in the app passes this today. It exists for the shape constraints
  // the fill enforces but no role expresses (top-end cap, draw sub-curve), and
  // HARNESS_CUT's `cutshape` arm measured those over 51 commanders: auto-fill
  // already enforces both, so on an assistant-built deck the categories are
  // empty, and the one commander family where they fired came out worse on
  // every metric. See the note at runCutAnalysis in BuildAssistant.jsx. The
  // parameter stays because the harness arm needs it and because roles use the
  // same mechanism — re-measure before wiring it into the app.
  excessCategories = [],
  // Optional protection inputs — see cutProtection. Omitted, nothing is
  // protected and the ranking is exactly what it was.
  engineNeeds = [],          // [{ enabler, label }] from commanderNeeds
  comboNames = null,         // Set of lowercased names in completed combos
}) {
  if (!plan) return null
  const over = totalCards - plan.deckSize
  // Bail BEFORE classifying anything. A deck at or under size is the normal
  // state and this memo reruns on every deckCards change, so the row loop below
  // was classifying ~100 cards — isManaSource, cardEnablers and (since the cut
  // started ranking on the fill's score) a full scoreCandidate each — to build a
  // list that was then thrown away unused.
  if (over <= 0) return { over, cutTarget: 0, recommended: [], extra: [], landOver: 0 }

  const targets = new Map(plan.roles.map(r => [r.role, r.target]))
  const counts = new Map(ROLE_ORDER.map(r => [r, 0]))
  const neededEnablers = new Set((engineNeeds || []).map(n => n?.enabler).filter(Boolean))
  const rows = []
  let totalLands = 0
  for (const dc of deckCards || []) {
    if (dc?.is_commander) continue
    const sf = sfMap?.[dc?.scryfall_id] || null
    const name = dc.name || ''
    const role = roleOf(dc)
    counts.set(role, (counts.get(role) || 0) + (dc.qty || 1))
    const isLand = (sf?.type_line || dc?.type_line || '').toLowerCase().includes('land')
    if (isLand) totalLands += (dc.qty || 1)
    const inclusion = inclusionOf(name) ?? 0
    const oracle = faceOracleText(sf, dc)
    const typeLine = faceTypeLine(sf, dc)
    // A land is already handled by the lands reserve, so only nonland rocks and
    // dorks need protecting here.
    const manaSource = !isLand && isManaSource(oracle, typeLine)
    const provides = neededEnablers.size
      ? [...cardEnablers(oracle, typeLine)].find(e => neededEnablers.has(e))
      : null
    rows.push({
      id: dc.id, name, role, isLand,
      qty: dc.qty || 1,
      scryfall_id: dc.scryfall_id,
      cmc: sf?.cmc ?? dc?.cmc ?? 0,
      inclusion, hasData: inclusion > 0,
      strength: strengthOf ? strengthOf(dc) : null,
      isManaSource: manaSource,
      neededEnabler: provides || null,
      isComboPiece: comboNames
        ? cardNameMatchKeys(name).some(k => comboNames.has(k))
        : false,
    })
  }
  const landTarget = targets.get(ROLE_LANDS) || 37
  const landOver = Math.max(0, totalLands - landTarget)
  // A land answers to the manabase target, not to whatever role the classifier
  // gave it, so its overage label reads "extra Lands".
  const asLandRole = r => (r.isLand ? { ...r, role: ROLE_LANDS } : r)

  // One category per over-target role, plus whatever shape constraints the
  // caller measured. Lands are excluded: they're handled by the landOver pool
  // below, which is this same rule applied to the manabase.
  const roleCategories = ROLE_ORDER
    .filter(role => role !== ROLE_LANDS)
    .map(role => ({
      label: `extra ${role}`,
      over: Math.max(0, (counts.get(role) || 0) - (targets.get(role) || 0)),
      includes: r => r.role === role,
    }))
  const nonland = assignCutTiers(
    rows.filter(r => !r.isLand && !lockedIds.has(r.id)),
    benchFor,
    [...excessCategories, ...roleCategories],
  )
  // Only nonbasic lands are cuttable (singletons); basics are multi-copy rows
  // managed by the lands step, so cutting one would gut the manabase.
  let landPool = []
  if (landOver > 0) {
    const lands = rows.filter(r => r.isLand && !isBasicLandName(r.name) && !lockedIds.has(r.id)).map(asLandRole)
    // Lands reach this list only because the manabase is already over target,
    // and the pool is pre-trimmed to the overage — so every one of them is by
    // construction "the worst of an overfilled category". That is EXCESS, and
    // it's the rule this whole tier generalises: lands had it first.
    landPool = takeRowsByQty(rankCutCandidates(lands), landOver)
      .map(r => ({ ...r, tier: CUT_TIER.EXCESS }))
  }
  const ranked = rankCutCandidates([...nonland, ...landPool])
  const recommended = takeRowsByQty(ranked, over)
  return {
    over,
    cutTarget: over,
    recommended,
    extra: ranked.slice(recommended.length, recommended.length + 6), // a few more "also consider"
    landOver,
  }
}

/**
 * Sort rows into CUT_TIER.BENCHED / EXCESS / TRIM. Protected rows are left
 * alone — rankCutCandidates overrides them to PROTECTED regardless, and a
 * protected card must not consume one of a category's EXCESS slots.
 *
 * A "category" is anything the deck can hold too many of, stated as
 * `{ label, over, includes(row) }`. Roles are the obvious ones, but they are not
 * the only ones: the top-end cap and the draw sub-curve are also counts the
 * build respects, just measured in mana value rather than role. Passing them in
 * as categories means the cut helper enforces the same shape the fill does,
 * instead of only the part of it that happens to be a role.
 *
 * Each category's EXCESS is capped at its own overage on purpose: if Ramp is
 * three over, only its three worst cards are "extra Ramp". A fourth would leave
 * the category UNDER target, which is a different (and worse) problem than the
 * deck being over 100 — so it stays in TRIM and is cut only if the overage
 * demands it.
 *
 * Categories are consulted in order and a row is claimed once. Callers list the
 * shape constraints first because they say something sharper: "this card is one
 * of too many six-drops" is a better reason to lose it than "Ramp is one over".
 */
function assignCutTiers(rows, benchFor, categories = []) {
  // The bench is a SUPPLY, not a rule. One unplayed card can replace exactly one
  // deck card, so `benchFor` returns an ordered list and each entry is spent
  // once — the role's strongest replacement against the role's weakest card,
  // then the next, and so on.
  //
  // Getting this wrong was very visible: with a single bench card compared
  // independently against every card in its role, one unplayed Hardened Scales
  // benched eight cards at once, each claiming "better available: Hardened
  // Scales". It can't replace eight. Worse, BENCHED outranks EXCESS, so those
  // eight false claims pushed 26 genuinely surplus lands down the list.
  const byRole = new Map()
  for (const r of rows) {
    if (cutProtection(r)) continue
    if (!byRole.has(r.role)) byRole.set(r.role, [])
    byRole.get(r.role).push(r)
  }
  const benched = new Map()
  for (const [role, group] of byRole) {
    const bench = (benchFor ? benchFor(role) : null) || []
    if (!bench.length) continue
    // Weakest deck card against the strongest replacement. Both sides are
    // monotonic, so the margin only shrinks — the first pair that fails to clear
    // the bar means no later pair can either.
    const weakest = [...group].sort((a, b) =>
      (cutStrength(a) - cutStrength(b)) || String(a.name || '').localeCompare(String(b.name || '')))
    for (let i = 0; i < bench.length && i < weakest.length; i++) {
      // RANK_BUCKET is the fill comparator's "same card" band: below it, two
      // cards are a tie as far as the ranking is concerned, so "you have
      // something better" would be noise dressed up as advice.
      if (clampStrength(bench[i].strength) - cutStrength(weakest[i]) < RANK_BUCKET) break
      benched.set(weakest[i].id, bench[i])
    }
  }
  const tiered = rows.map(r => (benched.has(r.id)
    ? { ...r, tier: CUT_TIER.BENCHED, benched: benched.get(r.id) }
    : r))
  const label = new Map()
  for (const cat of categories) {
    if (!(cat?.over > 0)) continue
    const members = tiered.filter(r =>
      r.tier == null && !label.has(r.id) && !cutProtection(r) && cat.includes(r))
    if (!members.length) continue
    // Weakest first within the category, capped at its overage.
    for (const r of takeRowsByQty(rankCutCandidates(members), cat.over)) {
      label.set(r.id, cat.label)
    }
  }
  return tiered.map(r => (r.tier == null && label.has(r.id))
    ? { ...r, tier: CUT_TIER.EXCESS, excessLabel: label.get(r.id) }
    : r)
}

// Take ranked rows until their COPIES cover `target`. Cutting removes a whole
// row (all its copies), so a qty-2 row counts as 2 toward the overage —
// slicing by row count instead would cut more copies than the deck is over.
function takeRowsByQty(ranked, target) {
  const out = []
  let covered = 0
  for (const r of ranked) {
    if (covered >= target) break
    out.push(r)
    covered += r.qty || 1
  }
  return out
}

// ── Combo inclusion by bracket ────────────────────────────────────────────────
// How many-piece a combo should be to suit a target Commander Bracket. Under
// the December 2026 rules two-card combos belong to High-Power and above (at
// any speed); Clash bars them, so it only takes longer chains:
//   • null (Any) / 4+ (High-Power, Unlimited) : any combo, incl. 2-card
//   • 3        (Clash)                         : 3-or-more-card combos only
//   • ≤ 2      (Battlecruiser / Exhibition)    : no combos suggested
// `pieceCount` is the total number of cards the combo uses.
export function comboFitsBracket(pieceCount, targetBracket) {
  if (targetBracket == null) return true
  if (targetBracket >= 4) return true
  if (targetBracket === 3) return (pieceCount || 0) >= 3
  return false
}

// A Commander Spellbook combo fits the deck only when its color identity is a
// subset of the commander's. Spellbook merges `almostIncluded` with
// `almostIncludedByAddingColors` (combos reachable only by adding off-color
// cards); a combo's `identity` is the union of its pieces' colors, so this both
// drops the add-colors group and guards any stray off-color combo. `identity` is
// a lowercase color string (e.g. "wu"); colorless ('c'/'') always fits.
export function comboInColorIdentity(combo, colorIdentity = []) {
  const allowed = new Set((colorIdentity || []).map(c => String(c).toLowerCase()))
  const id = String(combo?.identity || '').toLowerCase().replace(/[^wubrg]/g, '')
  return [...id].every(ch => allowed.has(ch))
}

// ── Post-fill combo completion ────────────────────────────────────────────────
// After auto-fill populates the deck we re-query Commander Spellbook on the FULL
// list and try to actually land some combos — adding the missing pieces and
// cutting lower-priority cards to make room. These pure helpers pick WHICH
// combos and pieces; the component resolves the cuts (via analyzeCut) + applies.

// Normalize Commander Spellbook `almostIncluded` rows into the compact combo
// shape the wizard reasons about, against a given deck + ownership snapshot.
// Kept 1–2-missing (the only ones worth "completing"), sorted owned-missing
// first then fewest-missing. Pure — the component and the post-fill pass share
// it so the summary list and the auto-completer agree. `deckNameKeys` /
// `ownedNameKeys` are Sets of lowercased card names.
export function mapAlmostCombos({ almost = [], deckNameKeys = new Set(), ownedNameKeys = new Set(), limit = Infinity } = {}) {
  return (almost || [])
    .map(c => {
      const uses = (c.uses || []).map(u => u.card?.name || u.template?.name || '').filter(Boolean)
      const produces = (c.produces || []).map(p => p.feature?.name).filter(Boolean)
      const missing = uses
        .filter(n => !deckNameKeys.has(n.toLowerCase()))
        .map(n => ({ name: n, owned: ownedNameKeys.has(n.toLowerCase()) }))
      return { id: c.id, uses, produces, missing }
    })
    .filter(c => c.missing.length >= 1 && c.missing.length <= 2)
    .sort((a, b) => {
      const ao = a.missing.every(m => m.owned) ? 0 : 1
      const bo = b.missing.every(m => m.owned) ? 0 : 1
      return (ao - bo) || (a.missing.length - b.missing.length)
    })
    .slice(0, limit)
}

// How many combos the post-fill pass should aim to complete, scaled by the
// target bracket (higher bracket → more combos, more cuts allowed). With no
// bracket chosen we aim LOW — a casual bracket-2 / low-3 deck — rather than the
// "Any" that comboFitsBracket treats null as, so an unspecified build doesn't
// get aggressively comboed. Bracket ≤ 2 explicitly wants none.
export function comboTargetForBracket(targetBracket) {
  if (targetBracket == null) return 1  // no bracket → aim for ~bracket 2 / low 3
  if (targetBracket <= 2) return 0     // Battlecruiser / Exhibition — combos discouraged
  if (targetBracket === 3) return 2    // Clash
  return 3                             // High-Power / Unlimited
}

// The bracket used to FILTER combos by piece count in the pass. A null target
// (no bracket chosen) maps to 3 — 3+-card combos only, no fast 2-card — matching
// the conservative comboTargetForBracket(null) aim.
export function effectiveComboBracket(targetBracket) {
  return targetBracket == null ? 3 : targetBracket
}

// Plan the post-fill combo completion: from the freshly-mapped near-complete
// combos, pick bracket-appropriate ones we can finish and collect the pieces to
// add, up to the bracket-scaled target. Source-aware, mirroring the auto-fill
// source the user chose:
//   • 'owned'       — only combos whose every missing piece is owned.
//   • 'recommended' — unowned pieces allowed too (they land on the buy list).
// Budget still gates every piece. Pieces are de-duped across combos and against
// what's already added / in the deck; a combo whose pieces were all pulled in by
// an earlier combo still counts as completed. Returns
// { pieces: [{ name, owned }], combosCompleted, protectedNames } — protectedNames
// (lowercased) are every card the chosen combos use, so the caller can keep the
// combos' already-in-deck pieces out of the cut pool.
// `maxPieces` caps how many missing pieces may be added in total — the caller
// passes the deck's remaining room (open slots + cuttable filler) so completing
// combos never pushes the deck past its size. A combo whose new pieces wouldn't
// fit is skipped (a smaller combo later may still fit); combos needing no new
// pieces always count as completed.
export function planComboCompletion({
  almostCombos = [],
  targetBracket = null,
  source = 'owned',
  addedNames = new Set(),
  deckNameKeys = new Set(),
  passesBudget = () => true,
  maxPieces = Infinity,
  // (newPieceNames, acceptedPieceNames) => bool — whether the deck's bracket
  // allowances still fit this combo's missing pieces on top of those already
  // accepted. Checked per combo, so a combo needing two Game Changers is
  // skipped whole rather than half-added.
  fitsBracket = () => true,
} = {}) {
  const target = comboTargetForBracket(targetBracket)
  if (target <= 0) return { pieces: [], combosCompleted: 0, protectedNames: new Set() }
  const effBracket = effectiveComboBracket(targetBracket)

  const finishable = (almostCombos || [])
    .filter(c => comboFitsBracket(c.uses.length, effBracket))
    .filter(c => c.missing.every(m => (source === 'recommended' || m.owned) && passesBudget(m.name)))
    .sort((a, b) => (a.missing.length - b.missing.length) || (a.uses.length - b.uses.length))

  const seen = new Set()
  const pieces = []
  const protectedNames = new Set()
  let combosCompleted = 0
  for (const combo of finishable) {
    if (combosCompleted >= target) break
    // Pieces this combo would newly add (not already queued / added / in deck).
    const newPieces = combo.missing.filter(m => {
      const key = m.name.toLowerCase()
      return !seen.has(key) && !addedNames.has(key) && !deckNameKeys.has(key)
    })
    if (pieces.length + newPieces.length > maxPieces) continue // wouldn't fit the deck
    if (!fitsBracket(newPieces.map(m => m.name), pieces.map(p => p.name))) continue
    for (const m of newPieces) {
      seen.add(m.name.toLowerCase())
      pieces.push({ name: m.name, owned: m.owned })
    }
    for (const u of combo.uses) protectedNames.add(String(u).toLowerCase())
    combosCompleted++
  }
  return { pieces, combosCompleted, protectedNames }
}

// ── Post-fill slot room ───────────────────────────────────────────────────────
// Open slots a post-fill pass may consume WITHOUT eating into the manabase.
//
// Every pass that runs after the main fill (engine, combo, Game Changer) sees a
// deck whose nonland slots are full but whose BASICS HAVEN'T BEEN ADDED YET —
// so `deckSize − populatedCount` looks like free space when most of it is the
// land reserve. Spending it leaves the basics top-up with only the leftovers and
// the build finishes below its land target: an 8-card engine pass plus a combo
// piece landed a deck on 34 lands against a target of 37.
//
// The basics top-up needs `landTarget − currentLands` of the open slots, so only
// what remains beyond that is actually spendable.
export function spendableSlotsAfterLands({ openSlots = 0, currentLands = 0, landTarget = 0 } = {}) {
  const landsShort = Math.max(0, landTarget - currentLands)
  return Math.max(0, openSlots - landsShort)
}

// ── Archetype-aware quota flexing ─────────────────────────────────────────────
// A selected EDHREC theme (Tokens, Spellslinger, Voltron, …) nudges the role
// quotas. Deltas only touch the FIXED roles — Synergy is the remainder, so
// trimming fixed roles automatically grows the themed-synergy slots, and adding
// to them shrinks it. First matching rule wins (slug matched case-insensitively).
// Order matters: first matching rule wins, so specific patterns precede generic
// ones (e.g. `self.?mill` reanimator before bare `mill`; `landfall` before the
// generic `\bramp\b` big-mana rule). EDHREC theme slugs are the tag's `sanitized`
// value (e.g. "aristocrats", "1-1-counters", "elves", "group-hug").
export const ARCHETYPE_RULES = [
  { match: /voltron|\baura|equipment|\bvehicle/, deltas: { [ROLE_PROTECTION]: 3, [ROLE_RAMP]: 1, [ROLE_WIPE]: -2 } },
  { match: /enchant/, deltas: { [ROLE_DRAW]: 2, [ROLE_PROTECTION]: 1 } }, // enchantress = draw engine, NOT voltron
  { match: /superfriends|planeswalker|\bwalkers?\b/, deltas: { [ROLE_PROTECTION]: 2, [ROLE_RAMP]: 1, [ROLE_WIPE]: 1, [ROLE_REMOVAL]: 1 } },
  { match: /spell|storm|magecraft|prowess|cantrip/, deltas: { [ROLE_DRAW]: 2, [ROLE_REMOVAL]: 1 } },
  { match: /control|tempo/, deltas: { [ROLE_REMOVAL]: 2, [ROLE_DRAW]: 1, [ROLE_WIPE]: 1 } },
  { match: /\bcombo\b/, deltas: { [ROLE_DRAW]: 2, [ROLE_PROTECTION]: 1, [ROLE_REMOVAL]: 1 } },
  { match: /extra.?turn/, deltas: { [ROLE_DRAW]: 1, [ROLE_PROTECTION]: 1 } }, // chain-and-protect finish
  { match: /extra.?combat|forced.?combat/, deltas: { [ROLE_PROTECTION]: 1, [ROLE_WIPE]: -1 } }, // aggro/voltron finisher
  { match: /infect|poison|toxic/, deltas: { [ROLE_PROTECTION]: 2, [ROLE_WIPE]: -1 } },
  { match: /group.?hug|politics|pillow.?fort|\bhug\b/, deltas: { [ROLE_WIPE]: 1, [ROLE_PROTECTION]: 1, [ROLE_DRAW]: 1 } },
  { match: /\bburn\b|group.?slug|\bpinger|\bpunish/, deltas: { [ROLE_REMOVAL]: 1, [ROLE_WIPE]: -1 } }, // direct damage doubles as reach
  { match: /reanimat|graveyard|recursion|self.?mill|dredge/, deltas: { [ROLE_DRAW]: 1 } },
  { match: /\bmill\b/, deltas: { [ROLE_REMOVAL]: 1, [ROLE_DRAW]: 1 } },
  { match: /blink|flicker/, deltas: { [ROLE_DRAW]: 1, [ROLE_REMOVAL]: 1 } },
  { match: /wheel/, deltas: { [ROLE_DRAW]: 2 } },
  { match: /monarch/, deltas: { [ROLE_DRAW]: 1, [ROLE_REMOVAL]: 1 } }, // draw engine you must defend
  { match: /theft|\bsteal|\bthief|mind.?control|\bthievery/, deltas: { [ROLE_REMOVAL]: 1 } },
  { match: /land|landfall/, deltas: { [ROLE_LANDS]: 2, [ROLE_RAMP]: 1 } },
  { match: /big.?mana|eldrazi|cheat|\bpolymorph|\bramp\b|stompy/, deltas: { [ROLE_RAMP]: 2, [ROLE_LANDS]: 1 } },
  { match: /cascade/, deltas: { [ROLE_DRAW]: 1, [ROLE_RAMP]: 1 } },
  { match: /artifact|affinity|\bthopter|treasure/, deltas: { [ROLE_RAMP]: 1, [ROLE_DRAW]: 1 } },
  { match: /token|\bgo.?wide\b|swarm|weenie|\banthem|populate/, deltas: { [ROLE_REMOVAL]: -1, [ROLE_WIPE]: -1 } },
  { match: /tribal|typal|\belves?\b|\bgoblins?\b|\bzombies?\b|\bdragons?\b|\bvampires?\b|\bslivers?\b|\bmerfolk\b|\bwarriors?\b|\bwizards?\b|\bknights?\b|\bcats?\b|\bdinosaur|\bhumans?\b|\bangels?\b|\bdemons?\b/, deltas: { [ROLE_REMOVAL]: -1, [ROLE_WIPE]: -1 } },
  { match: /sacrifice|aristocrat|\bblood\b|morbid|\bdeath/, deltas: { [ROLE_REMOVAL]: -1 } },
  { match: /\bcounters?\b|\+1\/\+1|proliferate/, deltas: { [ROLE_DRAW]: 1, [ROLE_WIPE]: -1 } },
  { match: /stax|hatebear|\btax(es)?\b|prison|discard/, deltas: { [ROLE_RAMP]: 1 } },
  { match: /devotion/, deltas: { [ROLE_RAMP]: 1 } },
  { match: /lifegain|life.?gain|life.?drain/, deltas: { [ROLE_WIPE]: -1 } },
  { match: /aggro|aggression|\bhaste\b|\bblitz\b|\bzoo\b/, deltas: { [ROLE_LANDS]: -1, [ROLE_RAMP]: -1 } },
]

// Returns the quota delta map for a theme slug ({} when no rule matches / balanced).
export function archetypeAdjustments(themeSlug = '') {
  const slug = String(themeSlug || '').toLowerCase()
  if (!slug) return {}
  const rule = ARCHETYPE_RULES.find(r => r.match.test(slug))
  return rule ? rule.deltas : {}
}

// ── Bracket-aware quota flexing ───────────────────────────────────────────────
// Target Commander Bracket reshapes the WHOLE fixed-role template off the B3
// "Clash" baseline (= COMMANDER_TEMPLATE as-is). Higher power → fewer lands +
// more ramp (lower curves, more fast mana), more card advantage + interaction,
// fewer board wipes (games end faster), more protection (defend the wincon), and
// fewer dedicated finisher slots (a compact combo wins). Lower power inverts it.
// December 2026 made Unlimited (5) a real target: it takes the high-power shape
// the old B4 "Optimized" had, and the new B4 High-Power keeps it for now —
// retuning B4 between the two is part of the Auto Build section of that work.
// null (no target) → no shift. These SUM with the archetype
// deltas (see combineTemplateDeltas), so e.g. a B4 Landfall deck's −2 land bracket
// shift and +2 land archetype shift cancel, keeping its lands high on purpose.
export const BRACKET_TEMPLATE_DELTAS = {
  1: { [ROLE_LANDS]: 2,  [ROLE_RAMP]: -2, [ROLE_DRAW]: -1, [ROLE_REMOVAL]: -2, [ROLE_WIPE]: 1,  [ROLE_PROTECTION]: -1, [ROLE_WINCON]: 2 },
  2: { [ROLE_LANDS]: 1,  [ROLE_RAMP]: -1, [ROLE_DRAW]: -1, [ROLE_REMOVAL]: -1, [ROLE_WIPE]: 1,  [ROLE_WINCON]: 1 },
  3: {},
  4: { [ROLE_LANDS]: -2, [ROLE_RAMP]: 2,  [ROLE_DRAW]: 1,  [ROLE_REMOVAL]: 2,  [ROLE_WIPE]: -1, [ROLE_PROTECTION]: 1,  [ROLE_WINCON]: -2 },
  5: { [ROLE_LANDS]: -2, [ROLE_RAMP]: 2,  [ROLE_DRAW]: 1,  [ROLE_REMOVAL]: 2,  [ROLE_WIPE]: -1, [ROLE_PROTECTION]: 1,  [ROLE_WINCON]: -2 },
}

// Quota delta map for a target bracket ({} for null / unknown / the B3 baseline).
export function bracketAdjustments(targetBracket) {
  if (targetBracket == null) return {}
  return BRACKET_TEMPLATE_DELTAS[targetBracket] || {}
}

// Sum any number of {role: delta} maps into one (missing roles treated as 0).
// Used to compose the archetype and bracket adjustments before applying them.
export function combineTemplateDeltas(...deltaMaps) {
  const out = {}
  for (const m of deltaMaps) {
    if (!m) continue
    for (const [role, d] of Object.entries(m)) out[role] = (out[role] || 0) + (d || 0)
  }
  return out
}

// Hard floor on the land count no archetype/bracket combination may drop below,
// so a stacked "−lands" shift can't gut the manabase (Karsten colored-source math
// stays the real check underneath). ~33 is the low end of a functional Commander
// manabase paired with adequate ramp.
export const LAND_FLOOR = 33

// Returns a new template with the (fixed-role) deltas applied. Counts clamp at
// 0 and min never exceeds ideal; the Lands ideal never drops below the floor
// (LAND_FLOOR for a 100-card deck; 60-card formats pass their own, see
// assistantFormat.js). Synergy stays 'remainder'.
export function applyTemplateAdjustments(template, deltas = {}, { landFloor = LAND_FLOOR } = {}) {
  if (!deltas || !Object.keys(deltas).length) return template
  const out = {}
  for (const role of Object.keys(template)) {
    const spec = template[role]
    const d = deltas[role]
    if (!spec || spec === 'remainder' || !d) { out[role] = spec; continue }
    let ideal = Math.max(0, (spec.ideal ?? 0) + d)
    if (role === ROLE_LANDS) ideal = Math.max(Math.min(landFloor, spec.ideal ?? landFloor), ideal)
    const min = Math.min(ideal, Math.max(0, (spec.min ?? 0) + d))
    out[role] = { min, ideal }
  }
  return out
}

// Sum of fixed (non-remainder) ideal counts — used to compute the Synergy
// remainder target so role ideals always add up to the deck size.
function remainderTarget(template, deckSize, commandSlots = 1) {
  let fixed = 0
  for (const role of Object.keys(template)) {
    const spec = template[role]
    if (spec && spec !== 'remainder') fixed += spec.ideal
  }
  // The command zone (commander, partner, or Oathbreaker + Signature Spell)
  // occupies slots but no role quota.
  return Math.max(0, deckSize - commandSlots - fixed)
}

// ── Derived role template ─────────────────────────────────────────────────────
// COMMANDER_TEMPLATE is one fixed shape applied to every deck, and it is the last
// large set of invented numbers in this system. Measured, it is badly wrong for
// any deck with a strong archetype: a Talrand list runs ~41 instants, and no
// arrangement of "Ramp 11 / Draw 12 / Removal 10 / Win Cons 10" produces that.
// Krenko comes out 14 creatures short of a real goblin deck; Sram 13 artifacts
// short. ARCHETYPE_RULES only nudges by 1-2, which is nothing against those gaps.
//
// So the SHAPE is derived from the commander's own EDHREC page — classify every
// cardview with the same coarseRole the assistant uses, weight by inclusion, and
// take proportions. Because it is proportions scaled to the deck's nonland
// budget, no page-coverage correction is needed: the scaling cancels.
//
// Crowd data supplies shape only. It does NOT supply quality — this project
// started from the crowd being measurably wrong (seven uncastable 6+ MV cards per
// deck), so the top-end cap, draw-quality rule and land math stay as overrides on
// top, and Lands are never derived (Karsten beats crowd averages).
//
// ⚠ MEASURED AND NOT SHIPPED. Kept because the negative result is worth more
// than the code, and because a fix to either problem below would make it viable.
//
// It was built to close the card-type gaps (Talrand -21 instants, Krenko -14
// creatures). Measured on those commanders it barely moved them: total type
// deviation fell only 8%, and creatures and sorceries got WORSE. Two reasons:
//
//   1. Type is orthogonal to function. Even a perfectly-shaped functional
//      template can't control the type mix, because a role like Synergy contains
//      both instants and creatures and auto-fill picks within it by inclusion.
//      Fixing the template was the wrong lever for the type problem.
//
//   2. It inherits our classifier's blind spots and hardens them into quotas.
//      Derived Win Cons came out ZERO for both Talrand and Krenko — real decks
//      obviously have win conditions, but a big evasive creature classifies as
//      Synergy rather than Finisher, so the derivation faithfully reproduces the
//      gap and would then instruct auto-fill to include none. A fixed guess that
//      is merely wrong is safer than a derived number that is confidently wrong.

/**
 * @param {Array} cards          [{ inclusionPct (0..1), oracle, type }]
 * @param {number} nonlandBudget slots to distribute (deckSize - 1 - lands)
 * @returns {Object} role → { min, ideal } summing to nonlandBudget, or {} when
 *                   the page is too thin to derive from.
 */
export function deriveRoleTemplate(cards = [], nonlandBudget = 62) {
  const weight = {}
  let covered = 0
  for (const c of cards) {
    const incl = Math.min(1, Math.max(0, c?.inclusionPct ?? 0))
    if (!incl || !c?.oracle) continue
    const type = String(c.type || '')
    if (type.toLowerCase().includes('land')) continue // manabase, not the spell mix
    covered += incl
    const shaped = { type_line: type, oracle_text: c.oracle }
    let role = granularToCoarse(getCardCategoryFromCard(shaped, shaped))
    // Derive with the SAME definition of Draw the live count uses. coarseRole
    // puts loot spells in Draw; our Draw quota deliberately doesn't. Deriving
    // the target from the crowd's definition and measuring it with ours would
    // leave Draw permanently short and make auto-fill overfill it forever.
    if (role === ROLE_DRAW && !cardRoleTags(c.oracle, type).roles.has(ROLE_DRAW)) {
      role = ROLE_SYNERGY
    }
    weight[role] = (weight[role] || 0) + incl
  }
  if (covered < 15) return {} // too thin to infer a shape from

  const total = Object.values(weight).reduce((a, b) => a + b, 0)
  if (total <= 0) return {}

  // Largest-remainder apportionment, so the roles sum to exactly the budget
  // rather than to whatever rounding produces.
  const entries = Object.entries(weight).map(([role, w]) => {
    const exact = (nonlandBudget * w) / total
    const n = Math.floor(exact)
    return { role, n, frac: exact - n }
  })
  let left = nonlandBudget - entries.reduce((a, e) => a + e.n, 0)
  entries.sort((a, b) => b.frac - a.frac)
  for (let i = 0; i < entries.length && left > 0; i++, left--) entries[i].n++

  const out = {}
  for (const { role, n } of entries) {
    if (role === ROLE_SYNERGY) { out[role] = 'remainder'; continue }
    out[role] = { min: Math.floor(n * 0.8), ideal: n }
  }
  return out
}

// ── Build plan analysis ───────────────────────────────────────────────────────

/**
 * Build a Commander deck plan from owned cards.
 *
 * @param {Object}   args
 * @param {Object}   args.commander         { name, color_identity }
 * @param {Array}    args.ownedCards         owned card rows (from collection/IDB)
 * @param {Object}   args.sfMap             scryfall metadata map keyed by scryfall_id
 * @param {Array}    [args.currentDeckCards] cards already in the deck (wizard progress)
 * @param {Object}   [args.template]        role quota template
 * @param {number}   [args.deckSize]        total deck size incl. commander
 * @returns {BuildPlan}
 */
export function analyzeBuildPlan({
  commander,
  ownedCards = [],
  sfMap = {},
  currentDeckCards = [],
  template = COMMANDER_TEMPLATE,
  deckSize = COMMANDER_DECK_SIZE,
  rulebreakers = null,
  // Format context (assistantFormat.js). The defaults are Commander's, so a
  // caller that passes nothing gets exactly the old behaviour.
  formatId = 'commander',
  formatLabel = 'Commander',
  commandSlots = 1,
  requireLegalityKey = false,
  legalityByName = null,
} = {}) {
  const commanderColorIdentity = Array.isArray(commander?.color_identity)
    ? commander.color_identity
    : []

  // Names already in the deck — used to mark candidates as added and to count
  // current per-role fill. Foil/non-foil collapse to the same name (singleton).
  const deckNames = new Set(
    currentDeckCards.flatMap(c => cardNameMatchKeys(c?.name)),
  )

  // ── Classify owned cards into roles, filtered by commander legality ─────────
  const buckets = new Map(ROLE_ORDER.map(r => [r, []]))
  let totalOwnedLegal = 0
  const seenNames = new Set() // de-dupe owned copies by name (singleton format)

  for (const card of ownedCards) {
    const sfCard = sfMap[card?.scryfall_id] || null
    const name = card?.name || sfCard?.name || ''
    const lowerName = name.toLowerCase()
    if (!lowerName || seenNames.has(lowerName)) continue

    // Tokens/emblems/dungeons can be physically owned (scanned alongside real
    // cards) but can never go in a deck. Their all-not_legal legalities are
    // often uncached, so the offline-first "default legal" fallback below would
    // otherwise let them through as candidates.
    const typeLine = (sfCard?.type_line || card?.type_line || '').toLowerCase()
    if (/\btoken\b|\bemblem\b|\bdungeon\b/.test(typeLine)) continue

    // Legality check needs color_identity + legalities; prefer the richer
    // Scryfall metadata, fall back to the owned row. Cards whose metadata hasn't
    // been fetched yet (no legalities) default to "legal" — offline-first, we'd
    // rather show an owned card than hide it on a cold cache.
    // type_line and cmc are carried so Rulebreaker exemptions can be evaluated
    // ("Angel cards", "creature cards with mana value 7 or greater", …).
    // A legality map carrying this format's key wins; legalityByName (the
    // name RPC, loaded for non-Commander formats) fills the gaps.
    const legalities = [sfCard?.legalities, card?.legalities, legalityByName?.get(lowerName)]
      .find(l => l && l[formatId] != null) || sfCard?.legalities || card?.legalities || {}
    // Outside Commander, an unknown status is not "legal": the cold-cache
    // fallback would offer Commander-only cards to an Oathbreaker or Brawl deck.
    if (requireLegalityKey && legalities[formatId] == null) continue
    const legalityCard = {
      name,
      type_line: sfCard?.type_line || card?.type_line || '',
      cmc: sfCard?.cmc ?? card?.cmc ?? 0,
      card_faces: sfCard?.card_faces || card?.card_faces || null,
      color_identity: sfCard?.color_identity || card?.color_identity || [],
      legalities,
    }
    const warnings = getCardLegalityWarnings({
      card: legalityCard,
      formatId,
      formatLabel,
      isEDH: true,
      commanderColorIdentity,
      rulebreakers,
    })
    if (warnings.length) continue // outside color identity or banned/not legal

    seenNames.add(lowerName)
    totalOwnedLegal++

    const role = granularToCoarse(getCardCategoryFromCard(card, sfCard))
    buckets.get(role).push({
      card,
      sfCard,
      name,
      cmc: sfCard?.cmc ?? card?.cmc ?? 0,
      edhrecInclusion: 0, // populated by enrichPlanWithEdhrec
      inDeck: deckNames.has(lowerName),
    })
  }

  // Default ranking: lowest CMC first, then alphabetical. EDHREC enrichment
  // re-ranks by inclusion afterwards.
  for (const list of buckets.values()) {
    list.sort((a, b) => (a.cmc - b.cmc) || a.name.localeCompare(b.name))
  }

  // ── Per-role gap math ───────────────────────────────────────────────────────
  const synergyTarget = remainderTarget(template, deckSize, commandSlots)
  const roles = ROLE_ORDER.map(role => {
    const spec = template[role]
    const target = spec === 'remainder' ? synergyTarget : (spec?.ideal ?? 0)
    const candidates = buckets.get(role)
    const current = candidates.filter(c => c.inDeck).length
    return {
      role,
      target,
      current,
      gap: Math.max(0, target - current),
      ownedCandidates: candidates,
      edhrecUpgrades: [], // filled by enrichPlanWithEdhrec
    }
  })

  return {
    commander: commander || null,
    commanderColorIdentity,
    totalOwnedLegal,
    deckSize,
    commandSlots,
    formatId,
    roles,
  }
}

// ── EDHREC enrichment ─────────────────────────────────────────────────────────

/**
 * Overlay EDHREC data onto a plan: boost owned candidates that EDHREC players
 * run (re-ranking each role by inclusion), and fill `edhrecUpgrades` with
 * high-inclusion cards the user does NOT own, bucketed into the same coarse
 * roles. Degrades gracefully — returns the plan unchanged if EDHREC is null.
 *
 * @param {BuildPlan} plan
 * @param {Function}  fetchEdhrec  async (commanderName) => edhrec result | null
 *                                 (inject `fetchEdhrecCommander` from deckBuilderApi)
 * @returns {Promise<BuildPlan>}
 */
// EDHREC reports `inclusion` as a raw deck count with `potentialDecks` as the
// denominator; the figure players expect is the percentage. Falls back to the
// raw value when the denominator is absent (keeps older fixtures/data working).
export function edhrecInclusionPct(cv) {
  const inc = cv?.inclusion ?? 0
  const pot = cv?.potentialDecks ?? 0
  return pot > 0 ? Math.min(100, Math.round((inc / pot) * 100)) : inc
}

// Win-cons safety net. For creature-combat / voltron / aggro commanders the
// deck's actual win conditions are big evasive beaters that classify as
// Synergy, not one of the win-con categories (Combo / Extra Turns / Drain /
// Finisher). That can leave the Win Cons step empty even for a deck with an
// obvious game plan. When the win-con upgrade pool is short of the role's
// ideal, borrow the highest-inclusion unowned *creatures and planeswalkers*
// from the Synergy pool (planeswalkers are the finishers in a superfriends
// list) so the step always offers real threats. Moves (not copies) so a card
// never appears in two steps. Mutates + returns `upgradesByRole`.
export function backfillWinconUpgrades(upgradesByRole, ownedWinCount = 0) {
  const winPool = upgradesByRole.get(ROLE_WINCON) || []
  const target = COMMANDER_TEMPLATE[ROLE_WINCON]?.ideal || 10
  const short = target - ownedWinCount - winPool.length
  if (short <= 0) return upgradesByRole

  const syn = upgradesByRole.get(ROLE_SYNERGY) || []
  const takenIdx = new Set()
  const picks = []
  const threats = syn
    .map((u, i) => ({ u, i }))
    .filter(({ u }) => /(creature|planeswalker)/i.test(u.type || ''))
    .sort((a, b) => (b.u.edhrecInclusion || 0) - (a.u.edhrecInclusion || 0))
  for (const { u, i } of threats) {
    if (picks.length >= short) break
    picks.push(u)
    takenIdx.add(i)
  }
  if (!picks.length) return upgradesByRole

  upgradesByRole.set(ROLE_SYNERGY, syn.filter((_, i) => !takenIdx.has(i)))
  upgradesByRole.set(ROLE_WINCON, [...winPool, ...picks])
  return upgradesByRole
}

// How many unowned EDHREC cards get their oracle text resolved. Below this,
// suggestions are classified from the section header / type line only — and any
// signal that needs rules text (the experimental scoring) scores them at zero.
// Exported + overridable so the A/B harness can measure what raising it buys.
export const UPGRADE_META_LIMIT = 250

// `isLegal(meta)`: optional format gate for not-owned suggestions, given the
// resolved metadata (undefined when the name wasn't resolved). Oathbreaker and
// the Brawl formats pass one, because EDHREC's pages list Commander cards.
export async function enrichPlanWithEdhrec(plan, fetchEdhrec, fetchCardMeta, { metaLimit = UPGRADE_META_LIMIT, isLegal = null } = {}) {
  if (!plan?.commander?.name || typeof fetchEdhrec !== 'function') return plan

  let data
  try {
    data = await fetchEdhrec(plan.commander.name)
  } catch {
    data = null
  }
  if (!data?.categories?.length) return plan

  // Flatten EDHREC cardviews into a name→{cv, header} map, keeping the best
  // inclusion seen (a card can appear in multiple EDHREC sections). We retain
  // the section header so not-owned upgrades can be bucketed functionally.
  const byName = new Map()
  for (const cat of data.categories) {
    for (const cv of cat.cards || []) {
      const key = (cv.name || '').toLowerCase()
      if (!key) continue
      const prev = byName.get(key)
      if (!prev || (cv.inclusion ?? 0) > (prev.cv.inclusion ?? 0)) {
        byName.set(key, { cv, header: cat.header || '' })
      }
    }
  }

  // Both full and front-face keys — EDHREC names DFCs by front face, owned
  // rows carry the full "Front // Back" name.
  const ownedNames = new Set()
  for (const role of plan.roles) {
    for (const c of role.ownedCandidates) for (const k of cardNameMatchKeys(c.name)) ownedNames.add(k)
  }

  // Resolve oracle text + art for the top unowned EDHREC cards so we can
  // classify them by *function* (Draw, Removal, …). EDHREC's default
  // sections are mostly type-based ("Creatures", "Instants") and only a couple
  // map to a role ("Mana Artifacts" → Ramp), so without rules text the
  // functional roles get no suggestions at all. Reuses the same batched name
  // lookup that resolves the tiles' art. Best-effort: degrades to header/type.
  let metaByName = new Map()
  if (typeof fetchCardMeta === 'function') {
    const unowned = [...byName.entries()]
      .filter(([key]) => !ownedNames.has(key))
      .sort((a, b) => (b[1].cv.inclusion ?? 0) - (a[1].cv.inclusion ?? 0))
      .slice(0, metaLimit)
      .map(([, v]) => v.cv.name)
    if (unowned.length) {
      try {
        const metas = await fetchCardMeta(unowned)
        for (const m of metas || []) if (m?.name) metaByName.set(m.name.toLowerCase(), m)
      } catch { /* fall back to header/type classification below */ }
    }
  }

  // Bucket NOT-owned EDHREC cards into coarse roles. Prefer real oracle-text
  // classification when we resolved it; otherwise infer from the section header
  // ("Mana Artifacts" → Ramp) and fall back to the type line. The user confirms
  // each pick regardless.
  const upgradesByRole = new Map(ROLE_ORDER.map(r => [r, []]))
  for (const [key, { cv, header }] of byName) {
    if (ownedNames.has(key)) continue
    const meta = metaByName.get(key)
    if (isLegal && !isLegal(meta)) continue
    const role = meta
      ? granularToCoarse(getCardCategoryFromCard(
          { type_line: meta.type_line || cv.type, oracle_text: meta.oracle_text || '' },
          { type_line: meta.type_line || cv.type, oracle_text: meta.oracle_text || '' }))
      : (edhrecHeaderToRole(header) ||
         granularToCoarse(getCardCategoryFromCard({ type_line: cv.type }, { type_line: cv.type })))
    upgradesByRole.get(role).push({
      name: cv.name,
      slug: cv.slug,
      // EDHREC's payload no longer carries cmc/type/color identity — prefer the
      // resolved metadata (our card RPC) so curve fit + display aren't all zero.
      cmc: meta?.cmc ?? cv.cmc ?? 0,
      type: meta?.type_line || cv.type || '',
      colorIdentity: meta?.color_identity || cv.colorIdentity || [],
      edhrecInclusion: edhrecInclusionPct(cv),
      // EDHREC's own synergy figure: how much MORE often this card appears in
      // this commander's decks than in all decks of the same color identity.
      // Positive = the deck specifically wants it; ~0 = a colour staple everyone
      // plays; negative = played LESS here than baseline, i.e. off-plan.
      // Empirical, so it covers archetypes no oracle-text rule can reach —
      // tribal payoffs, enchantress engines, the right cantrips for a
      // spellslinger. Fetched and normalized already; nothing consumed it.
      edhrecSynergy: cv.synergy ?? 0,
      image: meta?.image || null,
      // Rules text when the metadata batch resolved it. Unused by the shipped
      // assistant; the experimental scoring reads it to classify an unowned
      // suggestion by function rather than by popularity alone.
      oracle: meta?.oracle_text || '',
      source: 'edhrec',
    })
  }

  // Hybrid re-bucketing of owned candidates. EDHREC's own section is the most
  // reliable role signal we have for a card — it needs no oracle text, which the
  // local classifier depends on (and which is often missing on a cold cache).
  // So when an owned card EDHREC lists has a *function*-based header ("Mana
  // Artifacts" → Ramp, "Card Draw" → Draw), move it into that role and
  // tag it with EDHREC inclusion. Cards EDHREC doesn't list — or lists only under
  // a type-based header ("Creatures", "Instants") where edhrecHeaderToRole is
  // null — keep their local classification, so nothing the player owns vanishes.
  const rebucketed = new Map(ROLE_ORDER.map(r => [r, []]))
  for (const role of plan.roles) {
    for (const cand of role.ownedCandidates) {
      // byName is keyed by EDHREC names (front face for DFCs) — try both forms
      const entry = cardNameMatchKeys(cand.name).map(k => byName.get(k)).find(Boolean)
      const next = entry
        ? { ...cand, edhrecInclusion: edhrecInclusionPct(entry.cv), edhrecSynergy: entry.cv.synergy ?? 0 }
        : cand
      const edhrecRole = entry ? edhrecHeaderToRole(entry.header) : null
      ;(rebucketed.get(edhrecRole || role.role) || rebucketed.get(role.role)).push(next)
    }
  }

  // Safety net: top up a thin Win Cons pool with the deck's best creatures so
  // combat-combo / voltron commanders never see an empty step (see helper).
  backfillWinconUpgrades(upgradesByRole, (rebucketed.get(ROLE_WINCON) || []).length)

  // Return a cloned plan (new role objects + arrays) rather than mutating the
  // input in place: state-held arrays must not be mutated, and setPlan needs a
  // fresh reference to re-render. Per role:
  //   1) re-ranked owned candidates from the re-bucketed pool
  //   2) recompute current/gap (cards moved between roles), then attach the
  //      role's not-owned upgrade list, capped (under-built roles get headroom)
  const roles = plan.roles.map(role => {
    const ownedCandidates = (rebucketed.get(role.role) || [])
      .sort((a, b) =>
        (b.edhrecInclusion - a.edhrecInclusion) ||
        (a.cmc - b.cmc) ||
        a.name.localeCompare(b.name),
      )
    const current = ownedCandidates.filter(c => c.inDeck).length
    const gap = Math.max(0, role.target - current)
    const edhrecUpgrades = (upgradesByRole.get(role.role) || [])
      .sort((a, b) => b.edhrecInclusion - a.edhrecInclusion)
      .slice(0, upgradePoolDepth(gap))
    return { ...role, current, gap, ownedCandidates, edhrecUpgrades }
  })

  // Per-commander engine targets, derived from this page's inclusion data. Free
  // here: `byName` holds every cardview and `metaByName` the oracle text we
  // already fetched to classify them. Constants in engineEnablers are only a
  // fallback — measured across 51 commanders they were wrong by up to 4x, and
  // the true value varies 2.3-8.6 between commanders for the same enabler.
  const pageCards = [...byName.entries()].map(([key, { cv }]) => {
      const meta = metaByName.get(key)
      return {
        inclusionPct: (cv.potentialDecks || 0) > 0 ? (cv.inclusion || 0) / cv.potentialDecks : 0,
        oracle: meta?.oracle_text || '',
        type: meta?.type_line || cv.type || '',
        cmc: meta?.cmc ?? cv.cmc ?? 0,
      }
  })
  const budget = (plan.deckSize || COMMANDER_DECK_SIZE) - (plan.commandSlots || 1)
  const engineTargets = deriveEnablerTargets(pageCards, budget)
  // Type floors need only the type line, so they cover the whole page rather
  // than just the slice whose oracle text we could resolve.
  const typeFloors = deriveTypeFloors(pageCards, budget)
  // How many expensive cards real decks for THIS commander run — a dragon deck
  // and a spellslinger want wildly different numbers and the flat cap served
  // neither.
  const topEndAllowance = deriveTopEndAllowance(pageCards, 6, budget)
  // …and what share of the draw package real decks for this commander pay 4+
  // for. Same story as the top end: a spellslinger draws on cantrips, a big-mana
  // deck draws off six-drops, and one flat fraction was wrong for both.
  const drawExpensiveShare = deriveDrawExpensiveShare(pageCards, 4, budget)

  // Tune also scores the outgoing deck. A card missing from the binders can
  // fall below the per-role suggestion cutoff and still have a known rating.
  const edhrecInclusionByName = new Map()
  for (const [name, { cv }] of byName) {
    for (const key of cardNameMatchKeys(name)) edhrecInclusionByName.set(key, edhrecInclusionPct(cv))
  }
  return { ...plan, roles, engineTargets, typeFloors, topEndAllowance, drawExpensiveShare, edhrecInclusionByName }
}

// ── Recommander augmentation ──────────────────────────────────────────────────
// Attach deck-aware recommander.cards picks to a plan as a SEPARATE per-role
// list (role.recommenderUpgrades), so the UI can show EDHREC, recommander, or a
// blend. Each recRow is { name, type_line, oracle_text, cmc, colorIdentity,
// image, score } resolved from card_prints; we classify by real oracle text,
// drop owned cards, rank by score, and cap per role. Pure; returns a cloned
// plan (unchanged if nothing to add).
export function attachRecommenderUpgrades(plan, recRows) {
  if (!plan?.roles?.length || !recRows?.length) return plan

  const ownedNames = new Set()
  for (const role of plan.roles) {
    for (const c of role.ownedCandidates) for (const k of cardNameMatchKeys(c.name)) ownedNames.add(k)
  }

  const recByRole = new Map(ROLE_ORDER.map(r => [r, []]))
  const seen = new Set()
  let added = false
  for (const row of recRows) {
    const key = (row?.name || '').toLowerCase()
    if (!key || ownedNames.has(key) || seen.has(key)) continue
    seen.add(key)
    const role = granularToCoarse(getCardCategoryFromCard(
      { type_line: row.type_line, oracle_text: row.oracle_text || '' },
      { type_line: row.type_line, oracle_text: row.oracle_text || '' }))
    recByRole.get(role).push({
      name: row.name,
      slug: row.slug || null,
      cmc: row.cmc ?? 0,
      type: row.type_line || '',
      colorIdentity: row.colorIdentity || [],
      edhrecInclusion: 0,
      image: row.image || null,
      oracle: row.oracle_text || '', // see the matching field on EDHREC upgrades
      score: row.score ?? 0,
      source: 'recommander',
    })
    added = true
  }
  if (!added) return plan

  const roles = plan.roles.map(role => {
    const recs = (recByRole.get(role.role) || [])
      .sort((a, b) => (b.score - a.score) || (a.cmc - b.cmc) || a.name.localeCompare(b.name))
      .slice(0, upgradePoolDepth(role.gap || 0))
    return { ...role, recommenderUpgrades: recs }
  })
  return { ...plan, roles }
}

// The upgrade list to show for a role under a given suggestion source.
// 'edhrec' / 'recommander' return that source's list; 'both' merges them,
// de-duped by name (keeping the EDHREC entry for its inclusion %), ranked by
// the stronger of inclusion % / scaled score, capped to the role's headroom.
// `limit` caps the returned list. Default is the on-screen display cap; the
// auto-fill path passes a deep limit (or Infinity) so it can draw from the full
// retained pool after its own budget/bracket exclusions.
export function selectUpgrades(role, source = 'both', limit) {
  const cap = limit == null ? upgradeDisplayLimit(role?.gap || 0) : limit
  const edhrec = role?.edhrecUpgrades || []
  const rec = role?.recommenderUpgrades || []
  if (source === 'edhrec') return edhrec.slice(0, cap)
  if (source === 'recommander') return rec.slice(0, cap)
  const byName = new Map()
  for (const u of edhrec) byName.set(u.name.toLowerCase(), u)
  for (const u of rec) if (!byName.has(u.name.toLowerCase())) byName.set(u.name.toLowerCase(), u)
  return [...byName.values()]
    .sort((a, b) => (recRank(b) - recRank(a)) || (a.cmc - b.cmc) || a.name.localeCompare(b.name))
    .slice(0, cap)
}

// ── Mana curve targeting ──────────────────────────────────────────────────────
// The "right" average mana value differs by deck type: an aggressive or
// spellslinger list wants a low curve, a ramp / control / superfriends list
// tolerates a higher one. We target EDHREC's own data when we have it (the
// inclusion-weighted mean mana value of the cards real decks for this commander
// run — already theme-specific when a theme page was fetched), and fall back to
// a per-archetype heuristic otherwise.

// Per-archetype fallback target average mana value (nonland). First matching
// rule wins; default is a middling 3.2.
const CURVE_TARGET_RULES = [
  { match: /aggro|aggression|\bhaste\b|\bblitz\b/, avg: 2.6 },
  { match: /voltron|aura|equipment|hatebear|weenie/, avg: 2.8 },
  { match: /spell|storm|magecraft|prowess|cantrip/, avg: 2.9 },
  { match: /token|\bgo.?wide\b|swarm|sacrifice|aristocrat/, avg: 3.0 },
  { match: /\bcombo\b/, avg: 3.0 },
  { match: /control|tempo|stax|prison|\btax(es)?\b/, avg: 3.4 },
  { match: /reanimat|graveyard|recursion|self.?mill/, avg: 3.4 },
  { match: /land|landfall|ramp|big.?mana|superfriends|planeswalker/, avg: 3.6 },
]
export function archetypeTargetAvgCmc(themeSlug = '') {
  const slug = String(themeSlug || '').toLowerCase()
  const rule = slug && CURVE_TARGET_RULES.find(r => r.match.test(slug))
  return rule ? rule.avg : 3.2
}

// Inclusion-weighted mean nonland mana value across an EDHREC commander payload's
// cardviews. Returns null when the payload is missing or too sparse (< 15 nonland
// cardviews), so the caller falls back to the archetype heuristic.
export function edhrecTargetAvgCmc(edhrec) {
  let wsum = 0
  let w = 0
  let n = 0
  for (const cat of edhrec?.categories || []) {
    for (const cv of cat.cards || []) {
      if (/\bland\b/i.test(cv.type || '')) continue
      const cmc = cv.cmc ?? 0
      const weight = Math.max(1, cv.inclusion ?? 0)
      wsum += cmc * weight
      w += weight
      n++
    }
  }
  // wsum <= 0 means the payload carried no usable cmc (EDHREC dropped per-card
  // cmc from the commander page) — fall back to the archetype heuristic rather
  // than targeting an impossible average of 0 (which flags every deck as "high").
  if (n < 15 || w <= 0 || wsum <= 0) return null
  return wsum / w
}

// The target average mana value for a plan: EDHREC data first, archetype
// heuristic as the fallback. `themeSlug` narrows the heuristic when EDHREC is
// unavailable.
export function planTargetAvgCmc(edhrec, themeSlug = '') {
  return edhrecTargetAvgCmc(edhrec) ?? archetypeTargetAvgCmc(themeSlug)
}

// Deck's current average nonland mana value (commander excluded). Returns null
// for an empty nonland deck.
export function deckAvgCmc(deckCards, sfMapOrGetter) {
  const getSf = typeof sfMapOrGetter === 'function'
    ? sfMapOrGetter
    : (c) => (sfMapOrGetter || {})[c?.scryfall_id] || null
  let sum = 0
  let n = 0
  for (const c of deckCards || []) {
    if (c?.is_commander) continue
    const sf = getSf(c)
    const type = (sf?.type_line || c?.type_line || '').toLowerCase()
    if (type.includes('land')) continue
    const cmc = sf?.cmc ?? c?.cmc ?? 0
    const qty = c?.qty || 1
    sum += cmc * qty
    n += qty
  }
  return n ? sum / n : null
}

// Verdict comparing a deck's average mana value to its target. `tolerance` is
// the half-width of the "on curve" band. status ∈ 'low' | 'on' | 'high'.
export function curveVerdict(avg, target, tolerance = 0.35) {
  if (avg == null || target == null) return { status: 'on', delta: 0 }
  const delta = avg - target
  if (delta > tolerance) return { status: 'high', delta }
  if (delta < -tolerance) return { status: 'low', delta }
  return { status: 'on', delta }
}
