// Commander Brackets — the dated rules data. Dependency-free on purpose: the
// analyzer, the build assistant, the badge and tests all read it, and none of
// them should pull Supabase or Scryfall in to learn a constant.
//
// Source: Wizards' "Commander Brackets Beta Update" of 14 December 2026
// (https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-december-14-2026)
// and its one-page chart. Next scheduled check-ins: 8 March, 21 June,
// 4 October and 13 December 2027. A check-in is not a rules change — compare
// the announcement, the categorised list and the B&R separately, then bump
// BRACKET_RULES_ID when anything here changes.
//
// The Game Changers list used to be fetched from Scryfall (`is:gamechanger`,
// 7-day localStorage cache). That search is a flat list: it cannot say which
// cards are Permanent Fast Mana, and the December rules cap those separately.
// So the list ships here, categorised, and changes only with a code review.

export const BRACKET_RULES_ID = 'wotc-2026-12-14'

// Per-bracket limits. `gc` caps all Game Changers; `pfm` caps the Permanent
// Fast Mana subset (a PFM card spends BOTH allowances). Infinity = uncapped.
//   twoCardCombos   — intentional two-card loops, locks or wins
//   multipleExtraTurns — intent to take more than one extra turn
//   massLandDenial  — mass land destruction / denial
// The chart's approximate "turns of setup before a loss" is context for the
// pregame conversation only; nothing here measures it.
export const BRACKET_LIMITS = {
  1: { gc: 0,        pfm: 0,        twoCardCombos: false, multipleExtraTurns: false, massLandDenial: false, turns: '~9' },
  2: { gc: 0,        pfm: 0,        twoCardCombos: false, multipleExtraTurns: false, massLandDenial: false, turns: '~8' },
  3: { gc: 3,        pfm: 0,        twoCardCombos: false, multipleExtraTurns: false, massLandDenial: false, turns: '~7' },
  4: { gc: 6,        pfm: 3,        twoCardCombos: true,  multipleExtraTurns: true,  massLandDenial: false, turns: '~5' },
  5: { gc: Infinity, pfm: Infinity, twoCardCombos: true,  multipleExtraTurns: true,  massLandDenial: true,  turns: 'any' },
}

// Labels of the rules a pre-December manual choice was made under. A legacy
// choice keeps its old label so "Legacy B4 Optimized" never reads as the new
// B4 High-Power.
export const LEGACY_BRACKET_RULES_ID = 'wotc-2026-02-09'
export const LEGACY_BRACKET_LABELS = {
  1: 'Exhibition',
  2: 'Core',
  3: 'Upgraded',
  4: 'Optimized',
  5: 'cEDH',
}

export const GC_CATEGORY = {
  disruption: 'Disruption',
  tutors: 'Tutors',
  resource: 'Resource Advantage',
  pfm: 'Permanent Fast Mana',
  combo: 'Combo Pieces',
}

// The 59 Game Changers, by category, as published on 2026-12-14.
// Checksums: 17 Disruption, 15 Tutors, 11 Resource Advantage, 12 Permanent
// Fast Mana, 4 Combo Pieces (the test file pins these and the membership).
// Removed in December: Biorhythm, Coalition Victory, Consecrated Sphinx,
// Panoptic Mirror.
const LIST = {
  disruption: [
    'Aura Shards',
    'Braids, Cabal Minion',
    'Cyclonic Rift',
    'Drannith Magistrate',
    'Farewell',
    'Fierce Guardianship',
    'Force of Will',
    'Glacial Chasm',
    'Grand Arbiter Augustin IV',
    'Humility',
    'Narset, Parter of Veils',
    'Notion Thief',
    'Opposition Agent',
    'Orcish Bowmasters',
    "Teferi's Protection",
    'Tergrid, God of Fright',
    'The Tabernacle at Pendrell Vale',
  ],
  tutors: [
    'Crop Rotation',
    'Demonic Consultation',
    'Demonic Tutor',
    'Enlightened Tutor',
    'Entomb',
    'Gamble',
    'Gifts Ungiven',
    'Imperial Seal',
    'Intuition',
    'Mystical Tutor',
    'Natural Order',
    'Survival of the Fittest',
    'Tainted Pact',
    'Vampiric Tutor',
    'Worldly Tutor',
  ],
  resource: [
    "Bolas's Citadel",
    'Field of the Dead',
    'Griselbrand',
    "Jeska's Will",
    'Mana Drain',
    'Necropotence',
    'Rhystic Study',
    'Seedborn Muse',
    'Smothering Tithe',
    'Sylvan Primordial',
    'The One Ring',
  ],
  pfm: [
    'Ancient Tomb',
    'Chrome Mox',
    "Gaea's Cradle",
    'Gemstone Caverns',
    'Grim Monolith',
    "Lion's Eye Diamond",
    'Mana Vault',
    "Mishra's Workshop",
    'Mox Amber',
    'Mox Diamond',
    'Mox Opal',
    "Serra's Sanctum",
  ],
  combo: [
    'Ad Nauseam',
    'Displacer Kitten',
    "Thassa's Oracle",
    'Underworld Breach',
  ],
}

// Display name → category id, for every Game Changer.
export const GAME_CHANGERS = Object.freeze(Object.fromEntries(
  Object.entries(LIST).flatMap(([cat, names]) => names.map(n => [n, cat])),
))

export const GAME_CHANGER_NAMES = Object.freeze(Object.keys(GAME_CHANGERS))

// Match keys for a card name: the whole name and its front face, lowercased,
// with typographic apostrophes folded ("Tergrid, God of Fright // Tergrid's
// Lantern" ↔ "Tergrid, God of Fright"). Never substrings.
export function gameChangerKeys(name) {
  const full = String(name || '').trim().toLowerCase().replace(/[‘’]/g, "'")
  if (!full) return []
  const front = full.split('//')[0].trim()
  return front && front !== full ? [full, front] : [full]
}

const CATEGORY_BY_KEY = new Map()
for (const [name, cat] of Object.entries(GAME_CHANGERS)) {
  for (const key of gameChangerKeys(name)) CATEGORY_BY_KEY.set(key, cat)
}

// Category id of a Game Changer, or null when the card is not one.
export function gameChangerCategory(name) {
  for (const key of gameChangerKeys(name)) {
    const cat = CATEGORY_BY_KEY.get(key)
    if (cat) return cat
  }
  return null
}

export function isPermanentFastMana(name) {
  return gameChangerCategory(name) === 'pfm'
}

// The lowest bracket whose Game Changer and PFM caps fit these counts.
export function bracketForGameChangerCounts(gcTotal, pfmTotal) {
  for (const b of [1, 2, 3, 4, 5]) {
    const lim = BRACKET_LIMITS[b]
    if (gcTotal <= lim.gc && pfmTotal <= lim.pfm) return b
  }
  return 5
}
