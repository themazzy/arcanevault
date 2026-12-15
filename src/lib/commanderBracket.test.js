import { describe, it, expect, vi, afterEach } from 'vitest'

import {
  isMassLandDenial,
  isExtraTurn,
  isNonlandTutor,
  normalizeGameChangerNames,
  fetchGameChangerNames,
  analyzeBracket,
  resolveBracketBadge,
  deckBracketBadge,
  resolveBracketChoice,
  bracketEstimateNeedsWrite,
  withPendingLegacyBracket,
  grantsMultipleExtraTurns,
  getGameChangerNames,
  BRACKET_RULES_ID,
  deckBracketSummary,
  deckBracketTitle,
  isUnofficialBracketFormat,
} from './commanderBracket'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

// All oracle texts below are REAL Scryfall oracle text (fetched 2026-06),
// not paraphrases — detector regexes are validated against the actual wording.
const ORACLE = {
  armageddon:       'Destroy all lands.',
  jokulhaups:       "Destroy all artifacts, creatures, and lands. They can't be regenerated.",
  ruination:        'Destroy all nonbasic lands.',
  sunder:           "Return all lands to their owners' hands.",
  winterOrb:        "As long as this artifact is untapped, players can't untap more than one land during their untap steps.",
  impendingDisaster:'At the beginning of your upkeep, if there are seven or more lands on the battlefield, sacrifice this enchantment and destroy all lands.',
  wrathOfGod:       "Destroy all creatures. They can't be regenerated.",
  smallpox:         'Each player loses 1 life, discards a card, sacrifices a creature of their choice, then sacrifices a land of their choice.',
  wildfire:         'Each player sacrifices four lands of their choice. Wildfire deals 4 damage to each creature.',
  burningOfXinye:   'You destroy four lands you control, then target opponent destroys four lands they control. Then Burning of Xinye deals 4 damage to each creature.',
  tectonicHellion:  'Haste\nWhenever this creature attacks, each player who controls the most lands sacrifices two lands of their choice.',
  keldonArsonist:   '{1}, Sacrifice two lands: Destroy target land.',
  lotusField:       'Hexproof\nThis land enters tapped.\nWhen this land enters, sacrifice two lands.\n{T}: Add three mana of any one color.',
  timeWarp:         'Target player takes an extra turn after this one.',
  nexusOfFate:      "Take an extra turn after this one.\nIf Nexus of Fate would be put into a graveyard from anywhere, reveal Nexus of Fate and shuffle it into its owner's library instead.",
  temporalMastery:  "Take an extra turn after this one. Exile Temporal Mastery.\nMiracle {1}{U}",
  diabolicTutor:    'Search your library for a card, put that card into your hand, then shuffle.',
  cultivate:        'Search your library for up to two basic land cards, reveal those cards, put one onto the battlefield tapped and the other into your hand, then shuffle.',
  solRing:          '{T}: Add {C}{C}.',
}

describe('isMassLandDenial', () => {
  it('detects mass land destruction', () => {
    expect(isMassLandDenial(ORACLE.armageddon)).toBe(true)
    expect(isMassLandDenial(ORACLE.jokulhaups)).toBe(true)
    expect(isMassLandDenial(ORACLE.ruination)).toBe(true)
    expect(isMassLandDenial(ORACLE.impendingDisaster)).toBe(true)
  })
  it('detects mass land bounce and untap denial', () => {
    expect(isMassLandDenial(ORACLE.sunder)).toBe(true)
    expect(isMassLandDenial(ORACLE.winterOrb)).toBe(true)
  })
  it('does not flag board wipes or symmetric single-land sacrifice', () => {
    expect(isMassLandDenial(ORACLE.wrathOfGod)).toBe(false)
    expect(isMassLandDenial(ORACLE.smallpox)).toBe(false)
    expect(isMassLandDenial('')).toBe(false)
    expect(isMassLandDenial(null)).toBe(false)
  })
  it('detects fixed-count symmetric land destruction', () => {
    expect(isMassLandDenial(ORACLE.wildfire)).toBe(true)
    expect(isMassLandDenial(ORACLE.burningOfXinye)).toBe(true)
    expect(isMassLandDenial(ORACLE.tectonicHellion)).toBe(true)
  })
  it('does not flag land-sacrifice activation costs', () => {
    expect(isMassLandDenial(ORACLE.keldonArsonist)).toBe(false)
    expect(isMassLandDenial(ORACLE.lotusField)).toBe(false)
  })
  it('does not flag lands an effect spares with "except"', () => {
    // Elspeth Tirel's -5 put a mono-white tokens deck at Bracket 5.
    expect(isMassLandDenial('+2: You gain 1 life for each creature you control.\n−2: Create three 1/1 white Soldier creature tokens.\n−5: Destroy all other permanents except for lands and tokens.')).toBe(false)
    expect(isMassLandDenial('Destroy all lands except for Forests.')).toBe(true)
  })
})

describe('isExtraTurn', () => {
  it('detects extra-turn spells in both phrasings', () => {
    expect(isExtraTurn(ORACLE.timeWarp)).toBe(true)        // "takes an extra turn"
    expect(isExtraTurn(ORACLE.nexusOfFate)).toBe(true)     // "Take an extra turn"
    expect(isExtraTurn(ORACLE.temporalMastery)).toBe(true)
  })
  it('ignores unrelated cards', () => {
    expect(isExtraTurn(ORACLE.wrathOfGod)).toBe(false)
    expect(isExtraTurn(null)).toBe(false)
  })
})

describe('isNonlandTutor', () => {
  it('counts generic and creature tutors', () => {
    expect(isNonlandTutor(ORACLE.diabolicTutor)).toBe(true)
    expect(isNonlandTutor('Search your library for a creature card, reveal it, put it into your hand, then shuffle.')).toBe(true)
  })
  it('does not count land ramp as a tutor', () => {
    expect(isNonlandTutor(ORACLE.cultivate)).toBe(false)
    expect(isNonlandTutor('Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.')).toBe(false)
    expect(isNonlandTutor('Search your library for a Plains card.')).toBe(false)
  })
})

describe('normalizeGameChangerNames', () => {
  it('matches double-faced names by full name and front face', () => {
    const set = normalizeGameChangerNames(["Tergrid, God of Fright // Tergrid's Lantern", 'Rhystic Study'])
    expect(set.has('rhystic study')).toBe(true)
    expect(set.has('tergrid, god of fright')).toBe(true)
    expect(set.has("tergrid, god of fright // tergrid's lantern")).toBe(true)
  })
})

describe('fetchGameChangerNames', () => {
  it('returns the bundled December 2026 list without touching the network', async () => {
    const removeItem = vi.fn()
    vi.stubGlobal('localStorage', { removeItem, getItem: () => null, setItem: () => {} })
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const set = await fetchGameChangerNames()
    expect(set).toBe(getGameChangerNames())
    expect(set.has('rhystic study')).toBe(true)
    expect(set.has('griselbrand')).toBe(true)
    expect(set.has('consecrated sphinx')).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
    // The retired seven-day Scryfall cache is evicted.
    expect(removeItem).toHaveBeenCalledWith('arcanevault_game_changers_v1')
  })
})

describe('grantsMultipleExtraTurns', () => {
  it('detects a single effect granting several turns', () => {
    expect(grantsMultipleExtraTurns('Target player takes two extra turns after this one.')).toBe(true)
    expect(grantsMultipleExtraTurns(ORACLE.timeWarp)).toBe(false)
  })
})

describe('analyzeBracket', () => {
  const card = (name, oracle = '', cmc = 0) => ({ name, oracle_text: oracle, cmc, qty: 1 })
  const GC = ['Rhystic Study', 'Cyclonic Rift', 'Demonic Tutor', 'The One Ring', 'Necropotence', 'Smothering Tithe', 'Force of Will']
  const PFM = ['Ancient Tomb', 'Chrome Mox', 'Mana Vault', 'Mox Diamond']
  const deckOf = names => names.map(n => card(n))

  it('returns Bracket 2 (Battlecruiser baseline) for a deck with no flags', () => {
    const result = analyzeBracket({ cards: [card('Wrath of God', ORACLE.wrathOfGod, 4), card('Cultivate', ORACLE.cultivate, 3)] })
    expect(result.bracket).toBe(2)
    expect(result.label).toBe('Battlecruiser')
    expect(result.reasons).toHaveLength(0)
    expect(result.rulesVersion).toBe('wotc-2026-12-14')
  })

  it.each([
    [0, 2], [1, 3], [3, 3], [4, 4], [6, 4], [7, 5],
  ])('%i ordinary Game Changers → Bracket %i', (n, expected) => {
    expect(analyzeBracket({ cards: deckOf(GC.slice(0, n)) }).bracket).toBe(expected)
  })

  it('counts Permanent Fast Mana in both allowances', () => {
    const one = analyzeBracket({ cards: deckOf(['Ancient Tomb']) })
    expect(one.bracket).toBe(4)
    expect(one.gameChangers).toEqual(['Ancient Tomb'])
    expect(one.permanentFastMana).toEqual(['Ancient Tomb'])

    // Three PFM plus three other Game Changers is exactly the B4 limit.
    expect(analyzeBracket({ cards: deckOf([...PFM.slice(0, 3), ...GC.slice(0, 3)]) }).bracket).toBe(4)
    // A seventh Game Changer breaks the total cap.
    expect(analyzeBracket({ cards: deckOf([...PFM.slice(0, 3), ...GC.slice(0, 4)]) }).bracket).toBe(5)
    // Four PFM alone breaks the PFM cap.
    expect(analyzeBracket({ cards: deckOf(PFM) }).bracket).toBe(5)
  })

  it.each([
    ['Sol Ring', 2], ['Dark Ritual', 2], ['Mana Drain', 3], ['Mox Amber', 4], ['Mox Opal', 4], ['Gemstone Caverns', 4],
  ])('%s alone → Bracket %i', (name, expected) => {
    expect(analyzeBracket({ cards: [card(name)] }).bracket).toBe(expected)
  })

  it('no longer counts the four cards removed in December', () => {
    const result = analyzeBracket({ cards: deckOf(['Biorhythm', 'Coalition Victory', 'Consecrated Sphinx', 'Panoptic Mirror']) })
    expect(result.gameChangers).toEqual([])
    expect(result.bracket).toBe(2)
  })

  it('groups Game Changers by category', () => {
    const result = analyzeBracket({ cards: deckOf(['Mana Drain', 'Entomb', 'Ancient Tomb', "Thassa's Oracle"]) })
    expect(result.gameChangersByCategory).toEqual({
      resource: ['Mana Drain'], tutors: ['Entomb'], pfm: ['Ancient Tomb'], combo: ["Thassa's Oracle"],
    })
  })

  it('floors at 5 for mass land denial', () => {
    const result = analyzeBracket({ cards: [card('Armageddon', ORACLE.armageddon, 4)] })
    expect(result.bracket).toBe(5)
    expect(result.massLandDenial).toEqual(['Armageddon'])
  })

  it('allows one extra turn through Bracket 3, floors more than one at 4', () => {
    const one = analyzeBracket({ cards: [card('Time Warp', ORACLE.timeWarp, 5)] })
    expect(one.bracket).toBe(2)

    const two = analyzeBracket({ cards: [card('Time Warp', ORACLE.timeWarp, 5), card('Nexus of Fate', ORACLE.nexusOfFate, 7)] })
    expect(two.bracket).toBe(4)

    const stretch = analyzeBracket({ cards: [card('Time Stretch', 'Target player takes two extra turns after this one.', 10)] })
    expect(stretch.bracket).toBe(4)
  })

  it('floors any two-card combo at 4, however expensive', () => {
    const cards = [card("Thassa's Oracle", '', 2), card('Demonic Consultation', '', 1), card('Big Combo Piece', '', 8), card('Other Big Piece', '', 7)]
    const oracle = analyzeBracket({ cards, comboCardLists: [["Thassa's Oracle", 'Demonic Consultation']] })
    expect(oracle.bracket).toBe(4)
    // Both pieces are Game Changers too.
    expect(oracle.gameChangers).toEqual(["Thassa's Oracle", 'Demonic Consultation'])

    const slow = analyzeBracket({ cards, gameChangerNames: new Set(), comboCardLists: [['Big Combo Piece', 'Other Big Piece']] })
    expect(slow.bracket).toBe(4)
  })

  it('dedupes combo variants that use the same two cards', () => {
    const cards = [card('A', '', 1), card('B', '', 2), card('C', '', 3)]
    const result = analyzeBracket({
      cards,
      // Spellbook returns one entry per variant — A+B appears twice.
      comboCardLists: [['A', 'B'], ['B', 'A'], ['A', 'C']],
    })
    expect(result.twoCardCombos).toHaveLength(2)
    expect(result.reasons[0].reason).toContain('2 two-card combos')
    expect(result.reasons[0].reason).toContain('e.g.')
  })

  it('ignores 3+ card combos for the two-card floor', () => {
    const result = analyzeBracket({ cards: [card('A'), card('B'), card('C')], comboCardLists: [['A', 'B', 'C']] })
    expect(result.bracket).toBe(2)
    expect(result.twoCardCombos).toHaveLength(0)
  })

  it('reports tutors and non-Game-Changer fast mana as soft signals', () => {
    const result = analyzeBracket({
      cards: [card('Diabolic Tutor', ORACLE.diabolicTutor, 4), card('Sol Ring', ORACLE.solRing, 1)],
    })
    expect(result.bracket).toBe(2)
    expect(result.tutors).toEqual(['Diabolic Tutor'])
    expect(result.fastMana).toEqual(['Sol Ring'])
  })

  it('reports combosChecked=false when the combo check has not run', () => {
    expect(analyzeBracket({ cards: [] }).combosChecked).toBe(false)
    expect(analyzeBracket({ cards: [], comboCardLists: [] }).combosChecked).toBe(true)
  })

  it('matches a Game Changer commander by front face name', () => {
    expect(analyzeBracket({ cards: [card("Tergrid, God of Fright // Tergrid's Lantern")] }).bracket).toBe(3)
    expect(analyzeBracket({ cards: [card('Tergrid, God of Fright')] }).bracket).toBe(3)
  })

  it('still honours a caller-supplied Game Changer set', () => {
    const gc = normalizeGameChangerNames(['Custom Card'])
    const result = analyzeBracket({ cards: [card('Custom Card')], gameChangerNames: gc })
    expect(result.bracket).toBe(3)
    expect(result.gameChangersByCategory).toEqual({ other: ['Custom Card'] })
  })
})

describe('resolveBracketBadge', () => {
  it('returns null for no bracket (non-EDH decks, or never analyzed)', () => {
    expect(resolveBracketBadge(null)).toBeNull()
    expect(resolveBracketBadge(undefined)).toBeNull()
    expect(resolveBracketBadge(0)).toBeNull()
  })

  it('returns the matching bracket meta for 1-5', () => {
    expect(resolveBracketBadge(1).label).toBe('Exhibition')
    expect(resolveBracketBadge(2).label).toBe('Battlecruiser')
    expect(resolveBracketBadge(3).label).toBe('Clash')
    expect(resolveBracketBadge(4).label).toBe('High-Power')
    expect(resolveBracketBadge(5).label).toBe('Unlimited')
  })

  it('shows no badge for an out-of-range value instead of inventing Bracket 1', () => {
    expect(resolveBracketBadge(9)).toBeNull()
  })
})

describe('deckBracketBadge', () => {
  it('returns the bracket meta for EDH-style formats', () => {
    expect(deckBracketBadge('commander', 3)?.label).toBe('Clash')
    expect(deckBracketBadge('oathbreaker', 4)?.label).toBe('High-Power')
    expect(deckBracketBadge('brawl', 2)?.label).toBe('Battlecruiser')
    expect(deckBracketBadge('standardbrawl', 5)?.label).toBe('Unlimited')
  })

  it('defaults a missing format id to commander (same rule as the Builder index)', () => {
    expect(deckBracketBadge(null, 3)?.label).toBe('Clash')
    expect(deckBracketBadge(undefined, 3)?.label).toBe('Clash')
    expect(deckBracketBadge('', 3)?.label).toBe('Clash')
  })

  it('returns null for non-EDH formats even when a stale bracket is stored', () => {
    expect(deckBracketBadge('modern', 3)).toBeNull()
    expect(deckBracketBadge('standard', 3)).toBeNull()
  })

  it('returns null when no bracket has been persisted', () => {
    expect(deckBracketBadge('commander', null)).toBeNull()
    expect(deckBracketBadge('commander', undefined)).toBeNull()
    expect(deckBracketBadge('commander', 0)).toBeNull()
  })
})

describe('deckBracketSummary', () => {
  const R = BRACKET_RULES_ID

  it('marks Oathbreaker and both Brawl formats as unofficial estimates', () => {
    expect(isUnofficialBracketFormat('commander')).toBe(false)
    expect(isUnofficialBracketFormat(undefined)).toBe(false)
    expect(isUnofficialBracketFormat('modern')).toBe(false)
    for (const format of ['oathbreaker', 'brawl', 'standardbrawl']) {
      const summary = deckBracketSummary({ format, bracket: 3, bracketRules: R })
      expect(summary.unofficial).toBe(true)
      expect(deckBracketTitle(summary)).toMatch(/Unofficial estimate/)
    }
    expect(deckBracketSummary({ format: 'commander', bracket: 3, bracketRules: R }).unofficial).toBe(false)
  })

  it('shows only a number stamped with the current rules', () => {
    expect(deckBracketSummary({ format: 'commander', bracket: 4, bracketRules: R })).toMatchObject({ bracket: 4, label: 'High-Power', declared: false })
    expect(deckBracketSummary({ format: 'commander', bracket: 4 })).toBeNull()
    expect(deckBracketSummary({ format: 'commander', bracket: 4, bracketManual: true, bracketRules: 'wotc-2026-02-09' })).toBeNull()
  })

  it('marks an owner declaration and keeps the format and range rules', () => {
    expect(deckBracketSummary({ bracket: '3', bracketManual: true, bracketRules: R })).toMatchObject({ bracket: 3, declared: true })
    expect(deckBracketSummary({ format: 'modern', bracket: 3, bracketRules: R })).toBeNull()
    expect(deckBracketSummary({ format: 'commander', bracket: 9, bracketRules: R })).toBeNull()
    expect(deckBracketSummary(null)).toBeNull()
  })

  it('says who set it in the title', () => {
    expect(deckBracketTitle(deckBracketSummary({ bracket: 2, bracketRules: R }))).toMatch(/^Bracket 2 · Battlecruiser \(Estimated by DeckLoom\)/)
    expect(deckBracketTitle(deckBracketSummary({ bracket: 2, bracketManual: true, bracketRules: R }))).toContain('Set by the deck owner')
    expect(deckBracketTitle(null)).toBe('')
  })
})

describe('resolveBracketChoice', () => {
  const R = BRACKET_RULES_ID

  it('reads a declaration and an unreviewed legacy choice from the state row', () => {
    expect(resolveBracketChoice({ declared: 4, legacy_bracket: null }, {})).toEqual({ declared: 4, legacy: null })
    expect(resolveBracketChoice({ declared: null, legacy_bracket: 4, legacy_reviewed_at: null }, {}))
      .toEqual({ declared: null, legacy: 4 })
  })

  it('hides a legacy choice once the owner has reviewed it', () => {
    expect(resolveBracketChoice({ declared: 3, legacy_bracket: 4, legacy_reviewed_at: '2026-12-14T10:00:00Z' }, {}))
      .toEqual({ declared: 3, legacy: null })
  })

  it('prefers the row over the description mirror', () => {
    const meta = { bracket: 5, bracketManual: true, bracketRules: R }
    expect(resolveBracketChoice({ declared: null, estimate: 3 }, meta)).toEqual({ declared: null, legacy: null })
  })

  it('without a row, only a manual value stamped with the current rules is a declaration', () => {
    expect(resolveBracketChoice(null, { bracket: 4, bracketManual: true, bracketRules: R }))
      .toEqual({ declared: 4, legacy: null })
    expect(resolveBracketChoice(null, { bracket: 4, bracketManual: true }))
      .toEqual({ declared: null, legacy: 4 })
    expect(resolveBracketChoice(null, { bracket: 4, bracketManual: true, bracketRules: 'wotc-2026-02-09' }))
      .toEqual({ declared: null, legacy: 4 })
  })

  it('treats estimates and junk as no choice', () => {
    expect(resolveBracketChoice(null, { bracket: 3, bracketManual: false })).toEqual({ declared: null, legacy: null })
    expect(resolveBracketChoice(null, { bracket: 9, bracketManual: true })).toEqual({ declared: null, legacy: null })
    expect(resolveBracketChoice(null, null)).toEqual({ declared: null, legacy: null })
    expect(resolveBracketChoice({ declared: 0, legacy_bracket: 7 }, {})).toEqual({ declared: null, legacy: null })
  })
})

describe('bracketEstimateNeedsWrite', () => {
  const R = BRACKET_RULES_ID
  const synced = { bracket: 3, bracketManual: false, bracketRules: R }

  it('writes when there is no row yet', () => {
    expect(bracketEstimateNeedsWrite(null, {}, 3)).toBe(true)
  })

  it('skips a row and mirror that already match (no redundant write)', () => {
    expect(bracketEstimateNeedsWrite({ estimate: 3, declared: null, rules_version: R }, synced, 3)).toBe(false)
  })

  it('writes when the estimate or the rules version changed', () => {
    expect(bracketEstimateNeedsWrite({ estimate: 2, declared: null, rules_version: R }, synced, 3)).toBe(true)
    expect(bracketEstimateNeedsWrite({ estimate: 3, declared: null, rules_version: 'wotc-2026-02-09' }, synced, 3)).toBe(true)
  })

  it('writes when the description mirror drifted from the row', () => {
    const row = { estimate: 3, declared: null, rules_version: R }
    expect(bracketEstimateNeedsWrite(row, { bracket: 3, bracketManual: false }, 3)).toBe(true)
    expect(bracketEstimateNeedsWrite(row, { bracket: 4, bracketManual: true, bracketRules: R }, 3)).toBe(true)
  })

  it('mirrors the declaration, not the estimate, when one exists', () => {
    const row = { estimate: 3, declared: 4, rules_version: R }
    expect(bracketEstimateNeedsWrite(row, { bracket: 4, bracketManual: true, bracketRules: R }, 3)).toBe(false)
    expect(bracketEstimateNeedsWrite(row, synced, 3)).toBe(true)
  })

  it('never writes an out-of-range estimate', () => {
    expect(bracketEstimateNeedsWrite(null, {}, null)).toBe(false)
    expect(bracketEstimateNeedsWrite(null, {}, 6)).toBe(false)
  })
})

describe('withPendingLegacyBracket', () => {
  const meta = { format: 'commander', bracket: 3, bracketManual: false, bracketRules: BRACKET_RULES_ID }

  it('writes an unreviewed legacy pick back as an unstamped manual bracket', () => {
    const out = withPendingLegacyBracket(meta, { declared: null, legacy_bracket: 4, legacy_reviewed_at: null })
    expect(out).toEqual({ format: 'commander', bracket: 4, bracketManual: true })
    expect(resolveBracketChoice(null, out)).toEqual({ declared: null, legacy: 4 })
  })

  it('returns the same meta when nothing is pending', () => {
    expect(withPendingLegacyBracket(meta, null)).toBe(meta)
    expect(withPendingLegacyBracket(meta, { declared: 4, legacy_bracket: 2 })).toBe(meta)
    expect(withPendingLegacyBracket(meta, { declared: null, legacy_bracket: 4, legacy_reviewed_at: '2026-12-14T20:00:00Z' })).toBe(meta)
  })
})
