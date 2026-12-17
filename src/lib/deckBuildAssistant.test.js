import { describe, it, expect } from 'vitest'
import {
  binderPlacedCardIds,
  binderStockByName,
  fitsSpendLimit,
  buildBuyList,
  buyListText,
  tcgplayerMassEntryUrl,
  planAutoFill,
  passesPriceCap,
  recRank,
  deriveRoleTemplate,
  karstenSourcesNeeded,
  karstenColorRequirements,
  granularToCoarse,
  edhrecHeaderToRole,
  coarseRole,
  cutProtection,
  analyzeBuildPlan,
  enrichPlanWithEdhrec,
  archetypeAdjustments,
  bracketAdjustments,
  combineTemplateDeltas,
  applyTemplateAdjustments,
  comboFitsBracket,
  comboInColorIdentity,
  mapAlmostCombos,
  comboTargetForBracket,
  spendableSlotsAfterLands,
  effectiveComboBracket,
  planComboCompletion,
  bracketFlagFor,
  bracketFactsFor,
  bracketTotalsFromAnalysis,
  breachesBracketTarget,
  fitsBracketTotals,
  planTwoCardComboDrops,
  EMPTY_BRACKET_TOTALS,
  faceOracleText,
  faceTypeLine,
  producedColors,
  isManaSource,
  countManaSources,
  recommendedBasicCount,
  countColorPips,
  planBasicLands,
  basicsForAutoFill,
  describeAutoFillShortfall,
  isBasicLandName,
  rankCutCandidates,
  CUT_TIER,
  analyzeCut,
  edhrecInclusionPct,
  attachRecommenderUpgrades,
  backfillWinconUpgrades,
  selectUpgrades,
  rankOverallRecommendations,
  RECOMMANDER_RANK_SCALE,
  upgradeDisplayLimit,
  upgradePoolDepth,
  curveFitKey,
  archetypeTargetAvgCmc,
  edhrecTargetAvgCmc,
  planTargetAvgCmc,
  deckAvgCmc,
  curveVerdict,
  roleOfDeckCard,
  countByRole,
  pickCheapestEnglish,
  COMMANDER_TEMPLATE,
  ROLE_RAMP,
  ROLE_DRAW,
  ROLE_REMOVAL,
  ROLE_WIPE,
  ROLE_PROTECTION,
  ROLE_WINCON,
  ROLE_SYNERGY,
  ROLE_LANDS,
} from './deckBuildAssistant'

// ── Helpers ───────────────────────────────────────────────────────────────────
// Build an owned card row + matching Scryfall entry. Keyed by scryfall_id so
// analyzeBuildPlan's sfMap lookup resolves.
let idCounter = 0
function makeCard(name, { oracle = '', type = '', ci = [], legalities, cmc = 0, mana_cost = '', qty } = {}) {
  const id = `sf-${idCounter++}`
  return {
    row: { scryfall_id: id, name, ...(qty != null ? { qty } : {}) },
    sf: {
      [id]: {
        name,
        oracle_text: oracle,
        type_line: type,
        color_identity: ci,
        cmc,
        mana_cost,
        ...(legalities ? { legalities } : {}),
      },
    },
  }
}

function assemble(cards) {
  const ownedCards = cards.map(c => c.row)
  const sfMap = Object.assign({}, ...cards.map(c => c.sf))
  return { ownedCards, sfMap }
}

function role(plan, name) {
  return plan.roles.find(r => r.role === name)
}

// ── Binder availability ───────────────────────────────────────────────────────
describe('binderStockByName', () => {
  const folders = [
    { id: 'b1', type: 'binder' },
    { id: 'trade', type: 'binder' },
    { id: 'd1', type: 'deck' },
  ]
  const owned = [
    { id: 'c1', name: 'Sol Ring', qty: 3 },
    { id: 'c2', name: 'Delver of Secrets // Insectile Aberration', qty: 1 },
  ]
  const folderCards = [
    { folder_id: 'b1', card_id: 'c1', qty: 1 },
    { folder_id: 'trade', card_id: 'c1', qty: 1 },
    { folder_id: 'b1', card_id: 'c2', qty: 1 },
  ]

  it('counts binder copies as free and the rest as owned elsewhere', () => {
    const stock = binderStockByName({ owned, folders, folderCards })
    expect(stock.get('sol ring')).toEqual({ free: 2, other: 1 })
    expect(stock.get('delver of secrets')).toEqual({ free: 1, other: 0 })
  })

  it('moves copies in a skipped binder to elsewhere', () => {
    const stock = binderStockByName({ owned, folders, folderCards, skipIds: new Set(['trade']) })
    expect(stock.get('sol ring')).toEqual({ free: 1, other: 2 })
  })

  it('counts the linked deck’s own allocations as free', () => {
    const stock = binderStockByName({ owned, folders, folderCards, skipIds: new Set(['trade']), extraFree: [{ card_id: 'c1', qty: 1 }] })
    expect(stock.get('sol ring')).toEqual({ free: 2, other: 1 })
  })

  it('treats every copy as free when the folder read failed', () => {
    expect(binderStockByName({ owned, folders: null, folderCards }).get('sol ring')).toEqual({ free: 3, other: 0 })
  })
})

describe('fitsSpendLimit', () => {
  it('is open with no limit and closed to unpriced cards under one', () => {
    expect(fitsSpendLimit(null, 100, null)).toBe(true)
    expect(fitsSpendLimit(10, 0, null)).toBe(false)
    expect(fitsSpendLimit(10, 0, undefined)).toBe(false)
  })
  it('admits a card while the running total stays within the limit', () => {
    expect(fitsSpendLimit(10, 6, 4)).toBe(true)
    expect(fitsSpendLimit(10, 6, 4.01)).toBe(false)
    expect(fitsSpendLimit(0, 0, 0)).toBe(true)
    expect(fitsSpendLimit(0, 0, 0.1)).toBe(false)
  })
})

describe('binderPlacedCardIds', () => {
  const folders = [
    { id: 'b1', type: 'binder', description: '' },
    { id: 'b2', type: 'binder', description: '{"isGroup":true}' }, // group container
    { id: 'd1', type: 'deck', description: '' },
    { id: 'l1', type: 'list', description: '' },
  ]

  it('includes cards placed in a real binder', () => {
    const ids = binderPlacedCardIds(folders, [{ folder_id: 'b1', card_id: 'c1', qty: 2 }])
    expect(ids.has('c1')).toBe(true)
  })

  it('excludes cards placed only in decks or lists', () => {
    const ids = binderPlacedCardIds(folders, [
      { folder_id: 'd1', card_id: 'c-deck', qty: 1 },
      { folder_id: 'l1', card_id: 'c-list', qty: 1 },
    ])
    expect(ids.size).toBe(0)
  })

  it('ignores group binder folders and zero-qty placements', () => {
    const ids = binderPlacedCardIds(folders, [
      { folder_id: 'b2', card_id: 'c-group', qty: 1 },
      { folder_id: 'b1', card_id: 'c-zero', qty: 0 },
    ])
    expect(ids.size).toBe(0)
  })

  it('treats a missing qty as placed (legacy rows)', () => {
    const ids = binderPlacedCardIds(folders, [{ folder_id: 'b1', card_id: 'c1' }])
    expect(ids.has('c1')).toBe(true)
  })

  it('handles null/absent inputs', () => {
    expect(binderPlacedCardIds(null, null).size).toBe(0)
    expect(binderPlacedCardIds(folders, null).size).toBe(0)
  })
  it('leaves out skipped binders', () => {
    const ids = binderPlacedCardIds(
      [{ id: 'b1', type: 'binder' }, { id: 'b2', type: 'binder' }],
      [{ folder_id: 'b1', card_id: 'c1' }, { folder_id: 'b2', card_id: 'c2' }],
      new Set(['b2']),
    )
    expect([...ids]).toEqual(['c1'])
  })
})

// ── Auto-fill planning ────────────────────────────────────────────────────────
describe('passesPriceCap', () => {
  it('lets everything through when no cap is set', () => {
    expect(passesPriceCap(null, 63.15)).toBe(true)
    expect(passesPriceCap(null, undefined)).toBe(true)
    expect(passesPriceCap(null, null)).toBe(true)
  })

  it('admits at or under the cap, rejects over it', () => {
    expect(passesPriceCap(1, 0.42)).toBe(true)
    expect(passesPriceCap(1, 1)).toBe(true)
    expect(passesPriceCap(1, 1.01)).toBe(false)
    expect(passesPriceCap(1, 63.15)).toBe(false)
  })

  // The regression this whole gate exists for: unpriced candidates used to pass,
  // and since auto-fill priced almost nothing it considered — unowned EDHREC
  // suggestions carry no card data at all — a €1 build filled up with €20-60
  // cards. Unknown price must fail closed.
  it('rejects a card whose price has not been looked up yet', () => {
    expect(passesPriceCap(1, undefined)).toBe(false)
  })

  it('rejects a card with no price data at all', () => {
    expect(passesPriceCap(1, null)).toBe(false)
  })

  it('falls back to the local printing only while the lookup is outstanding', () => {
    expect(passesPriceCap(1, undefined, 0.5)).toBe(true)
    expect(passesPriceCap(1, undefined, 9)).toBe(false)
    // A resolved "no price" is an answer, not a gap — the fallback must not
    // override it, or an owned cheap printing would smuggle in a card whose
    // cheapest English print we could not price.
    expect(passesPriceCap(1, null, 0.5)).toBe(false)
    // And a resolved price always wins over the local copy's price.
    expect(passesPriceCap(1, 0.4, 80)).toBe(true)
    expect(passesPriceCap(1, 80, 0.4)).toBe(false)
  })

  it('keeps auto-fill from picking over-cap cards in any pass', () => {
    const priced = { 'Sol Ring': 0.9, 'Deflecting Swat': 57.07, 'Arcane Signet': 0.6, 'Arid Mesa': 26.79 }
    const cand = name => ({ name, sfCard: null, edhrecInclusion: 0 })
    const picks = planAutoFill({
      roles: [
        { role: ROLE_RAMP, target: 2, ownedCandidates: [cand('Sol Ring'), cand('Deflecting Swat'), cand('Arcane Signet')] },
        { role: ROLE_LANDS, target: 37, ownedCandidates: [] },
      ],
      liveCounts: new Map([[ROLE_RAMP, 0]]),
      totalCards: 1, deckSize: 100,
      landsTarget: 1, currentLands: 0,
      nonbasicTarget: 1, currentNonbasicLands: 0,
      landCandidates: [cand('Arid Mesa')],
      // Exactly how the assistant wires the gate: name → cheapest price → cap.
      exclude: c => !passesPriceCap(1, priced[c.name]),
    })
    // Quota, spillover and the land pass all refuse the over-cap cards, and the
    // build comes up short rather than going over.
    expect(picks.map(p => p.cand.name)).toEqual(['Sol Ring', 'Arcane Signet'])
  })
})

describe('planAutoFill', () => {
  const cand = (name, inclusion = 0) => ({ name, sfCard: null, edhrecInclusion: inclusion })
  const roles = [
    { role: ROLE_RAMP, target: 2, ownedCandidates: [cand('Sol Ring'), cand('Arcane Signet'), cand('Cultivate')] },
    { role: ROLE_DRAW, target: 1, ownedCandidates: [cand('Divination')] },
    { role: ROLE_LANDS, target: 37, ownedCandidates: [] },
  ]
  const counts = entries => new Map(entries)

  it('fills each role gap with top candidates in order, then spills leftovers into open slots', () => {
    const picks = planAutoFill({
      roles,
      liveCounts: counts([[ROLE_RAMP, 0], [ROLE_DRAW, 0]]),
      totalCards: 1, deckSize: 100,
      landsTarget: 0, currentLands: 0,
    })
    // Quota picks first (Ramp 2, Draw 1), then the leftover Ramp candidate
    // spills over — an empty slot is worse than extra ramp.
    expect(picks.map(p => p.cand.name)).toEqual(['Sol Ring', 'Arcane Signet', 'Divination', 'Cultivate'])
    expect(picks[3].role).toBe(ROLE_RAMP) // spillover keeps its origin role
  })

  it('respects the live count for quota picks (spillover fills the rest)', () => {
    const picks = planAutoFill({
      roles,
      liveCounts: counts([[ROLE_RAMP, 1], [ROLE_DRAW, 1]]),
      totalCards: 3, deckSize: 100,
      landsTarget: 0, currentLands: 0,
    })
    // Quota pass takes only Sol Ring (Ramp 1/2 → need 1; Draw already met);
    // 96 slots remain, so the rest of the pools spill in rank order.
    expect(picks[0].cand.name).toBe('Sol Ring')
    expect(picks.map(p => p.cand.name).sort()).toEqual(['Arcane Signet', 'Cultivate', 'Divination', 'Sol Ring'])
  })

  it('does not spill when the budget is already spent', () => {
    // 2 slots, 2 quota picks → the leftover Ramp candidates must NOT spill.
    const picks = planAutoFill({
      roles,
      liveCounts: counts([[ROLE_RAMP, 0], [ROLE_DRAW, 0]]),
      totalCards: 98, deckSize: 100,
      landsTarget: 0, currentLands: 0,
    })
    expect(picks).toHaveLength(2)
  })

  it('skips excluded candidates (added / budget / bracket) — even in spillover', () => {
    const picks = planAutoFill({
      roles,
      liveCounts: counts([[ROLE_RAMP, 0], [ROLE_DRAW, 0]]),
      totalCards: 1, deckSize: 100,
      landsTarget: 0, currentLands: 0,
      exclude: c => c.name === 'Sol Ring',
    })
    expect(picks.map(p => p.cand.name)).toEqual(['Arcane Signet', 'Cultivate', 'Divination'])
  })

  it("spillover tops up from other roles' suggestions when one role's pool runs dry", () => {
    // Wincon has no candidates at all; Draw has more suggestions than its own
    // gap. With slots left, the surplus Draw picks must fill the hole.
    const picks = planAutoFill({
      roles: [
        { role: ROLE_WINCON, target: 3, ownedCandidates: [], upgrades: [] },
        { role: ROLE_DRAW, target: 1, ownedCandidates: [], upgrades: [cand('Rhystic Study', 60), cand('Mystic Remora', 40), cand('Brainstorm', 30)] },
      ],
      liveCounts: counts([[ROLE_WINCON, 0], [ROLE_DRAW, 0]]),
      totalCards: 96, deckSize: 100,
      landsTarget: 0, currentLands: 0,
      source: 'recommended',
    })
    expect(picks.map(p => p.cand.name)).toEqual(['Rhystic Study', 'Mystic Remora', 'Brainstorm'])
    expect(picks.map(p => p.role)).toEqual([ROLE_DRAW, ROLE_DRAW, ROLE_DRAW])
  })

  it('reserves land slots: nonland picks stop at deckSize minus the lands still needed', () => {
    // 3 slots left, 2 reserved for lands → only 1 nonland pick allowed.
    const picks = planAutoFill({
      roles,
      liveCounts: counts([[ROLE_RAMP, 0], [ROLE_DRAW, 0]]),
      totalCards: 97, deckSize: 100,
      landsTarget: 37, currentLands: 35,
    })
    expect(picks.filter(p => p.role !== ROLE_LANDS)).toHaveLength(1)
  })

  it('adds nonbasic lands up to the nonbasic target, never a name twice', () => {
    const picks = planAutoFill({
      roles: [{ role: ROLE_LANDS, target: 37, ownedCandidates: [] }],
      liveCounts: counts([]),
      totalCards: 1, deckSize: 100,
      landsTarget: 37, currentLands: 0,
      nonbasicTarget: 2, currentNonbasicLands: 0,
      landCandidates: [cand('Command Tower'), cand('Command Tower'), cand('Exotic Orchard'), cand('Path of Ancestry')],
    })
    expect(picks.map(p => p.cand.name)).toEqual(['Command Tower', 'Exotic Orchard'])
    expect(picks.every(p => p.role === ROLE_LANDS)).toBe(true)
  })

  it('never spends a nonbasic land slot on Wastes or Snow-Covered basics', () => {
    const picks = planAutoFill({
      roles: [{ role: ROLE_LANDS, target: 37, ownedCandidates: [] }],
      liveCounts: counts([]),
      totalCards: 1, deckSize: 100,
      landsTarget: 37, currentLands: 0,
      nonbasicTarget: 3, currentNonbasicLands: 0,
      landCandidates: [cand('Wastes'), cand('Snow-Covered Forest'), cand('Command Tower'), cand('Exotic Orchard')],
    })
    expect(picks.map(p => p.cand.name)).toEqual(['Command Tower', 'Exotic Orchard'])
  })

  it('returns nothing when the deck is already full', () => {
    const picks = planAutoFill({
      roles,
      liveCounts: counts([[ROLE_RAMP, 0]]),
      totalCards: 100, deckSize: 100,
      landsTarget: 37, currentLands: 30,
    })
    expect(picks).toHaveLength(0)
  })

  it('ignores suggestion pools with the default binders-only source', () => {
    const withUpgrades = [
      { role: ROLE_DRAW, target: 3, ownedCandidates: [cand('Divination')], upgrades: [cand('Rhystic Study', 60)] },
    ]
    const picks = planAutoFill({
      roles: withUpgrades,
      liveCounts: counts([[ROLE_DRAW, 0]]),
      totalCards: 1, deckSize: 100,
      landsTarget: 0, currentLands: 0,
    })
    expect(picks.map(p => p.cand.name)).toEqual(['Divination'])
    expect(picks[0].owned).toBe(true)
  })

  it("source 'recommended' ranks owned + suggestions purely by recommendation strength", () => {
    // The unowned staples outrank the owned card — ownership must not matter.
    const withUpgrades = [
      { role: ROLE_DRAW, target: 3, ownedCandidates: [cand('Divination', 5)], upgrades: [cand('Rhystic Study', 60), cand('Mystic Remora', 40)] },
    ]
    const picks = planAutoFill({
      roles: withUpgrades,
      liveCounts: counts([[ROLE_DRAW, 0]]),
      totalCards: 1, deckSize: 100,
      landsTarget: 0, currentLands: 0,
      source: 'recommended',
    })
    expect(picks.map(p => [p.cand.name, p.owned])).toEqual([
      ['Rhystic Study', false],
      ['Mystic Remora', false],
      ['Divination', true],
    ])
  })

  it("source 'recommended' merges land pools by rank and skips basics", () => {
    const picks = planAutoFill({
      roles: [{ role: ROLE_LANDS, target: 37, ownedCandidates: [] }],
      liveCounts: counts([]),
      totalCards: 1, deckSize: 100,
      landsTarget: 37, currentLands: 0,
      nonbasicTarget: 3, currentNonbasicLands: 0,
      landCandidates: [cand('Command Tower', 30)],
      landUpgrades: [cand('Forest', 99), cand('Exotic Orchard', 50), cand('Reliquary Tower', 20)],
      source: 'recommended',
    })
    expect(picks.map(p => [p.cand.name, p.owned])).toEqual([
      ['Exotic Orchard', false],
      ['Command Tower', true],
      ['Reliquary Tower', false],
    ])
  })

  // ── Curve-aware picking ──────────────────────────────────────────────────────
  const candC = (name, inclusion, cmc) => ({ name, sfCard: null, edhrecInclusion: inclusion, cmc })

  it('breaks near-ties toward the curve the deck needs, keeping strong cards on top', () => {
    // Three similarly-rated draw spells (inclusion within one bucket) at CMC
    // 2/4/6, plus a clearly stronger staple. Deck runs HIGH → cheaper wins the
    // tie, but the strong card still leads regardless of its curve fit.
    const roles = [{
      role: ROLE_DRAW, target: 4, ownedCandidates: [],
      upgrades: [candC('Cheap Draw', 41, 2), candC('Mid Draw', 40, 4), candC('Pricey Draw', 42, 6), candC('Best Draw', 90, 6)],
    }]
    const picks = planAutoFill({
      roles,
      liveCounts: new Map([[ROLE_DRAW, 0]]),
      totalCards: 1, deckSize: 100,
      landsTarget: 0, currentLands: 0,
      source: 'recommended',
      targetCmc: 3, curveStatus: 'high',
    })
    const order = picks.map(p => p.cand.name)
    expect(order[0]).toBe('Best Draw')                    // strongest card first, curve be damned
    expect(order.indexOf('Cheap Draw')).toBeLessThan(order.indexOf('Pricey Draw')) // cheaper wins the tie
  })

  it('a low deck curve pulls the pricier of two near-equal cards up', () => {
    const roles = [{
      role: ROLE_DRAW, target: 4, ownedCandidates: [],
      upgrades: [candC('Cheap Draw', 41, 2), candC('Pricey Draw', 42, 6)],
    }]
    const picks = planAutoFill({
      roles,
      liveCounts: new Map([[ROLE_DRAW, 0]]),
      totalCards: 1, deckSize: 100,
      landsTarget: 0, currentLands: 0,
      source: 'recommended',
      targetCmc: 3, curveStatus: 'low',
    })
    const order = picks.map(p => p.cand.name)
    expect(order.indexOf('Pricey Draw')).toBeLessThan(order.indexOf('Cheap Draw'))
  })

  it('without a curve target the order is unchanged (pure rank then cmc)', () => {
    const roles = [{
      role: ROLE_DRAW, target: 4, ownedCandidates: [],
      upgrades: [candC('Pricey Draw', 42, 6), candC('Cheap Draw', 41, 2)],
    }]
    const picks = planAutoFill({
      roles,
      liveCounts: new Map([[ROLE_DRAW, 0]]),
      totalCards: 1, deckSize: 100,
      landsTarget: 0, currentLands: 0,
      source: 'recommended',
      // no targetCmc → legacy behavior: higher inclusion first, then cmc asc
    })
    expect(picks.map(p => p.cand.name)).toEqual(['Pricey Draw', 'Cheap Draw'])
  })
})

describe('curveFitKey', () => {
  it('prefers cheaper when high, pricier when low, near-target when on curve', () => {
    expect(curveFitKey(2, 'high', 3)).toBeLessThan(curveFitKey(6, 'high', 3))
    expect(curveFitKey(6, 'low', 3)).toBeLessThan(curveFitKey(2, 'low', 3))
    expect(curveFitKey(3, 'on', 3)).toBeLessThan(curveFitKey(6, 'on', 3))
    expect(curveFitKey(3, 'on', 3)).toBeLessThan(curveFitKey(1, 'on', 3))
  })
})

// ── Karsten source requirements ───────────────────────────────────────────────
describe('karstenSourcesNeeded', () => {
  it('matches the 2022 99-card table on exact entries', () => {
    expect(karstenSourcesNeeded(1, 1)).toBe(19) // C — Monastery Swiftspear
    expect(karstenSourcesNeeded(1, 2)).toBe(19) // 1C — Ledger Shredder
    expect(karstenSourcesNeeded(2, 2)).toBe(30) // CC — Lord of Atlantis
    expect(karstenSourcesNeeded(2, 4)).toBe(26) // 2CC — Wrath of God
    expect(karstenSourcesNeeded(3, 4)).toBe(33) // 1CCC — Cryptic Command
    expect(karstenSourcesNeeded(4, 4)).toBe(39) // CCCC — Dawn Elemental
  })

  it('clamps mana value into the table range', () => {
    expect(karstenSourcesNeeded(1, 9)).toBe(14)  // beyond 6 → 6-drop requirement
    expect(karstenSourcesNeeded(2, 1)).toBe(30)  // below range → first row
    expect(karstenSourcesNeeded(5, 5)).toBe(36)  // 5+ pips reuse the 4-pip row
  })
})

describe('karstenColorRequirements', () => {
  const card = (name, mana_cost, cmc, type = 'Creature') =>
    ({ name, mana_cost, cmc, type_line: type })

  it('takes the most demanding spell per color and reports it', () => {
    const reqs = karstenColorRequirements([
      card('Divine Smite', '{1}{W}', 2),
      card('Wrath of God', '{2}{W}{W}', 4),
      card('Island', '', 0, 'Basic Land — Island'),
    ], () => null)
    expect(reqs.W).toEqual({ needed: 26, pips: 2, cmc: 4, card: 'Wrath of God' })
    expect(reqs.U).toBeUndefined() // lands never set requirements
  })

  it('ignores hybrid and Phyrexian pips (payable another way)', () => {
    const reqs = karstenColorRequirements([
      card('Kitchen Finks', '{1}{G/W}{G/W}', 3),
      card('Dismember', '{1}{B/P}{B/P}', 3),
    ], () => null)
    expect(reqs).toEqual({})
  })

  it('sets independent requirements per color of a multicolor cost', () => {
    const reqs = karstenColorRequirements([
      card('Narset, Parter of Veils', '{1}{U}{U}', 3),
      card('Lightning Helix', '{R}{W}', 2),
    ], () => null)
    expect(reqs.U.needed).toBe(28) // 1CC row
    expect(reqs.R.needed).toBe(19) // 1C row
    expect(reqs.W.needed).toBe(19)
  })
})

// ── Buy the gap ───────────────────────────────────────────────────────────────
describe('buildBuyList / buyListText / tcgplayerMassEntryUrl', () => {
  const stockOf = entries => new Map(entries.map(([k, free, other]) => [k, { free, other }]))

  it('splits deck copies into free, owned elsewhere and missing', () => {
    const { toBuy, elsewhere: inDecks, totals } = buildBuyList([
      { name: 'Sol Ring', qty: 1 },        // free in a binder
      { name: 'Rhystic Study', qty: 1 },   // owned, but in another deck
      { name: 'Smothering Tithe', qty: 1 },// not owned
    ], stockOf([['sol ring', 1, 0], ['rhystic study', 0, 1]]))
    expect(toBuy).toEqual([{ name: 'Smothering Tithe', qty: 1 }])
    expect(inDecks).toEqual([{ name: 'Rhystic Study', qty: 1 }])
    expect(totals).toEqual({ need: 3, free: 1, elsewhere: 1, missing: 1 })
  })

  it('counts per copy: three needed with one free and one elsewhere leaves one to buy', () => {
    const { rows, toBuy, elsewhere } = buildBuyList([
      { name: 'Relentless Rats', qty: 2 },
      { name: 'Relentless Rats', qty: 1 },
    ], stockOf([['relentless rats', 1, 1]]))
    expect(rows).toEqual([{ name: 'Relentless Rats', need: 3, free: 1, elsewhere: 1, missing: 1, basic: false }])
    expect(toBuy).toEqual([{ name: 'Relentless Rats', qty: 1 }])
    expect(elsewhere).toEqual([{ name: 'Relentless Rats', qty: 1 }])
  })

  it('counts basics but keeps them off the buy list', () => {
    const { toBuy, basics, totals } = buildBuyList([{ name: 'Forest', qty: 12 }], stockOf([['forest', 4, 0]]))
    expect(toBuy).toEqual([])
    expect(basics).toEqual([{ name: 'Forest', need: 12, free: 4, elsewhere: 0, missing: 8, basic: true }])
    expect(totals.missing).toBe(8)
  })

  it('matches availability by front face for DFCs', () => {
    const { toBuy } = buildBuyList(
      [{ name: 'Henrika Domnathi // Henrika, Infernal Seer', qty: 1 }],
      stockOf([['henrika domnathi', 1, 0]]),
    )
    expect(toBuy).toHaveLength(0)
  })

  it('treats a missing stock map as nothing owned', () => {
    expect(buildBuyList([{ name: 'Sol Ring', qty: 1 }], null).toBuy).toEqual([{ name: 'Sol Ring', qty: 1 }])
  })

  it('renders the plain-text list and the mass-entry URL (front faces only)', () => {
    const items = [
      { name: 'Smothering Tithe', qty: 1 },
      { name: 'Henrika Domnathi // Henrika, Infernal Seer', qty: 1 },
    ]
    expect(buyListText(items)).toBe('1 Smothering Tithe\n1 Henrika Domnathi // Henrika, Infernal Seer')
    const url = tcgplayerMassEntryUrl(items)
    expect(url).toContain('tcgplayer.com/massentry?c=')
    expect(decodeURIComponent(url.split('c=')[1])).toBe('1 Smothering Tithe||1 Henrika Domnathi')
    expect(tcgplayerMassEntryUrl([])).toBeNull()
  })
})

// ── Granular → coarse mapping ─────────────────────────────────────────────────
describe('granularToCoarse', () => {
  it('maps functional categories to their coarse role', () => {
    expect(granularToCoarse('Ramp')).toBe(ROLE_RAMP)
    expect(granularToCoarse('Cost Reduction')).toBe(ROLE_RAMP)
    expect(granularToCoarse('Card Draw')).toBe(ROLE_DRAW)
    expect(granularToCoarse('Tutor')).toBe(ROLE_DRAW)
    expect(granularToCoarse('Removal')).toBe(ROLE_REMOVAL)
    expect(granularToCoarse('Counterspell')).toBe(ROLE_REMOVAL)
    expect(granularToCoarse('Burn')).toBe(ROLE_REMOVAL)
    expect(granularToCoarse('Board Wipe')).toBe(ROLE_WIPE)
    expect(granularToCoarse('Protection')).toBe(ROLE_PROTECTION)
    expect(granularToCoarse('Combo')).toBe(ROLE_WINCON)
    expect(granularToCoarse('Extra Turns')).toBe(ROLE_WINCON)
    expect(granularToCoarse('Drain')).toBe(ROLE_WINCON)
    expect(granularToCoarse('Finisher')).toBe(ROLE_WINCON)
    expect(granularToCoarse('Land')).toBe(ROLE_LANDS)
  })

  it('falls through unmapped categories to Synergy', () => {
    expect(granularToCoarse('Tokens')).toBe(ROLE_SYNERGY)
    expect(granularToCoarse('Creature')).toBe(ROLE_SYNERGY)
    expect(granularToCoarse('Graveyard')).toBe(ROLE_SYNERGY)
    expect(granularToCoarse('Other')).toBe(ROLE_SYNERGY)
    expect(granularToCoarse('anything-unknown')).toBe(ROLE_SYNERGY)
  })
})

describe('backfillWinconUpgrades', () => {
  const upg = (name, type, inc) => ({ name, type, edhrecInclusion: inc })
  const mapWith = (win, syn) => new Map([
    [ROLE_WINCON, win],
    [ROLE_SYNERGY, syn],
  ])

  it('borrows top-inclusion Synergy creatures into an empty Win Cons pool', () => {
    const m = mapWith([], [
      upg('Craterhoof Behemoth', 'Creature — Beast', 42),
      upg('Rhythm of the Wild', 'Enchantment', 55),   // not a creature — skipped
      upg('Pathbreaker Ibex', 'Creature — Goat', 30),
    ])
    backfillWinconUpgrades(m, 0)
    const winNames = m.get(ROLE_WINCON).map(u => u.name)
    // Highest-inclusion creature first; the non-creature enchantment is left alone.
    expect(winNames).toEqual(['Craterhoof Behemoth', 'Pathbreaker Ibex'])
    expect(m.get(ROLE_SYNERGY).map(u => u.name)).toEqual(['Rhythm of the Wild'])
  })

  it('does not backfill when the win-con pool already meets the target', () => {
    const win = Array.from({ length: 10 }, (_, i) => upg(`Win ${i}`, 'Creature', 20))
    const m = mapWith(win, [upg('Beater', 'Creature', 99)])
    backfillWinconUpgrades(m, 0)
    expect(m.get(ROLE_WINCON)).toHaveLength(10)
    expect(m.get(ROLE_SYNERGY).map(u => u.name)).toEqual(['Beater'])
  })

  it('counts owned win-cons against the target so the borrow stops early', () => {
    const m = mapWith([], [
      upg('A', 'Creature', 50), upg('B', 'Creature', 40), upg('C', 'Creature', 30),
    ])
    // 8 owned + 0 in pool vs ideal 10 → only 2 slots short.
    backfillWinconUpgrades(m, 8)
    expect(m.get(ROLE_WINCON).map(u => u.name)).toEqual(['A', 'B'])
    expect(m.get(ROLE_SYNERGY).map(u => u.name)).toEqual(['C'])
  })

  it('is a no-op when Synergy has no creatures or planeswalkers to lend', () => {
    const m = mapWith([], [upg('Anthem', 'Enchantment', 60)])
    backfillWinconUpgrades(m, 0)
    expect(m.get(ROLE_WINCON)).toEqual([])
    expect(m.get(ROLE_SYNERGY).map(u => u.name)).toEqual(['Anthem'])
  })

  it('also borrows planeswalkers (superfriends finishers)', () => {
    const m = mapWith([], [
      upg('Teferi, Temporal Archmage', 'Legendary Planeswalker — Teferi', 70),
      upg('Mana Rock', 'Artifact', 90),  // not a threat — left in Synergy
    ])
    backfillWinconUpgrades(m, 0)
    expect(m.get(ROLE_WINCON).map(u => u.name)).toEqual(['Teferi, Temporal Archmage'])
    expect(m.get(ROLE_SYNERGY).map(u => u.name)).toEqual(['Mana Rock'])
  })
})

// ── EDHREC section header → coarse role ───────────────────────────────────────
describe('edhrecHeaderToRole', () => {
  it('maps functional EDHREC section headers to coarse roles', () => {
    expect(edhrecHeaderToRole('Mana Artifacts')).toBe(ROLE_RAMP)
    expect(edhrecHeaderToRole('Ramp')).toBe(ROLE_RAMP)
    expect(edhrecHeaderToRole('Card Draw')).toBe(ROLE_DRAW)
    expect(edhrecHeaderToRole('Card Advantage')).toBe(ROLE_DRAW)
    expect(edhrecHeaderToRole('Lands')).toBe(ROLE_LANDS)
    expect(edhrecHeaderToRole('Board Wipes')).toBe(ROLE_WIPE)
    expect(edhrecHeaderToRole('Protection')).toBe(ROLE_PROTECTION)
    expect(edhrecHeaderToRole('Removal')).toBe(ROLE_REMOVAL)
    expect(edhrecHeaderToRole('Counterspells')).toBe(ROLE_REMOVAL)
  })

  it('returns null for type-based headers (caller falls back to type line)', () => {
    expect(edhrecHeaderToRole('Creatures')).toBeNull()
    expect(edhrecHeaderToRole('Instants')).toBeNull()
    expect(edhrecHeaderToRole('')).toBeNull()
  })
})

describe('coarseRole', () => {
  it('classifies a card via its oracle text', () => {
    const role = coarseRole(
      { name: 'Sol Ring' },
      { oracle_text: '{T}: Add {C}{C}.', type_line: 'Artifact' },
    )
    expect(role).toBe(ROLE_RAMP)
  })
})

// ── analyzeBuildPlan ──────────────────────────────────────────────────────────
describe('analyzeBuildPlan', () => {
  it('buckets owned cards into coarse roles', () => {
    const cards = [
      makeCard('Cultivate', { oracle: 'Search your library for up to two basic land cards.', type: 'Sorcery' }),
      makeCard('Divination', { oracle: 'Draw two cards.', type: 'Sorcery' }),
      makeCard('Murder', { oracle: 'Destroy target creature.', type: 'Instant' }),
      makeCard('Wrath of God', { oracle: 'Destroy all creatures.', type: 'Sorcery' }),
      makeCard('Forest', { oracle: '', type: 'Basic Land — Forest' }),
    ]
    const { ownedCards, sfMap } = assemble(cards)
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })

    expect(role(plan, ROLE_RAMP).ownedCandidates.map(c => c.name)).toContain('Cultivate')
    expect(role(plan, ROLE_DRAW).ownedCandidates.map(c => c.name)).toContain('Divination')
    expect(role(plan, ROLE_REMOVAL).ownedCandidates.map(c => c.name)).toContain('Murder')
    expect(role(plan, ROLE_WIPE).ownedCandidates.map(c => c.name)).toContain('Wrath of God')
    expect(role(plan, ROLE_LANDS).ownedCandidates.map(c => c.name)).toContain('Forest')
    expect(plan.totalOwnedLegal).toBe(5)
  })

  it('excludes cards outside the commander color identity', () => {
    const cards = [
      makeCard('Lightning Bolt', { oracle: 'Deals 3 damage to any target.', type: 'Instant', ci: ['R'] }),
      makeCard('Counterspell', { oracle: 'Counter target spell.', type: 'Instant', ci: ['U'] }),
    ]
    const { ownedCards, sfMap } = assemble(cards)
    // Mono-blue commander: red card must be filtered out.
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: ['U'] }, ownedCards, sfMap })

    expect(plan.totalOwnedLegal).toBe(1)
    const removal = role(plan, ROLE_REMOVAL).ownedCandidates.map(c => c.name)
    expect(removal).toContain('Counterspell')
    expect(removal).not.toContain('Lightning Bolt')
  })

  it('excludes cards banned in commander', () => {
    const cards = [
      makeCard('Channel', { oracle: 'Draw a card.', type: 'Sorcery', ci: [], legalities: { commander: 'banned' } }),
      makeCard('Brainstorm', { oracle: 'Draw three cards.', type: 'Instant', ci: ['U'], legalities: { commander: 'legal' } }),
    ]
    const { ownedCards, sfMap } = assemble(cards)
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: ['U'] }, ownedCards, sfMap })

    const draw = role(plan, ROLE_DRAW).ownedCandidates.map(c => c.name)
    expect(draw).toContain('Brainstorm')
    expect(draw).not.toContain('Channel')
  })

  it('excludes tokens/emblems even when legality metadata is missing', () => {
    const cards = [
      // Owned token row with NO legalities — the offline-first "default legal"
      // fallback must not let it through as a candidate.
      makeCard('Wizard', { oracle: 'Whenever you cast a noncreature spell, this token deals 1 damage to each opponent.', type: 'Token Creature — Wizard' }),
      makeCard('Monarch Emblem', { oracle: 'At the beginning of your end step, draw a card.', type: 'Emblem' }),
      makeCard('Murder', { oracle: 'Destroy target creature.', type: 'Instant', ci: ['B'] }),
    ]
    const { ownedCards, sfMap } = assemble(cards)
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: ['B'] }, ownedCards, sfMap })

    expect(plan.totalOwnedLegal).toBe(1)
    const all = plan.roles.flatMap(r => r.ownedCandidates.map(c => c.name))
    expect(all).toContain('Murder')
    expect(all).not.toContain('Wizard')
    expect(all).not.toContain('Monarch Emblem')
  })

  it('de-dupes owned copies by name (singleton)', () => {
    const a = makeCard('Sol Ring', { oracle: '{T}: Add {C}{C}.', type: 'Artifact' })
    // Second physical copy, different scryfall_id (different printing).
    const b = makeCard('Sol Ring', { oracle: '{T}: Add {C}{C}.', type: 'Artifact' })
    const { ownedCards, sfMap } = assemble([a, b])
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })

    expect(role(plan, ROLE_RAMP).ownedCandidates.filter(c => c.name === 'Sol Ring')).toHaveLength(1)
    expect(plan.totalOwnedLegal).toBe(1)
  })

  it('computes gaps from current deck contents', () => {
    const cards = [
      makeCard('Cultivate', { oracle: 'Search your library for up to two basic land cards.', type: 'Sorcery' }),
      makeCard('Kodama\'s Reach', { oracle: 'Search your library for up to two basic land cards.', type: 'Sorcery' }),
    ]
    const { ownedCards, sfMap } = assemble(cards)
    const plan = analyzeBuildPlan({
      commander: { name: 'Cmd', color_identity: [] },
      ownedCards,
      sfMap,
      currentDeckCards: [{ name: 'Cultivate' }],
    })
    const ramp = role(plan, ROLE_RAMP)
    expect(ramp.target).toBe(COMMANDER_TEMPLATE[ROLE_RAMP].ideal)
    expect(ramp.current).toBe(1)
    expect(ramp.gap).toBe(ramp.target - 1)
    // Cultivate is marked as already in the deck.
    expect(ramp.ownedCandidates.find(c => c.name === 'Cultivate').inDeck).toBe(true)
  })

  it('gives Synergy a remainder target that balances the deck', () => {
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] } })
    const fixedIdeal = [ROLE_LANDS, ROLE_RAMP, ROLE_DRAW, ROLE_REMOVAL, ROLE_WIPE, ROLE_PROTECTION, ROLE_WINCON]
      .reduce((sum, r) => sum + COMMANDER_TEMPLATE[r].ideal, 0)
    // 99 nonland-commander slots minus the fixed ideals.
    expect(role(plan, ROLE_SYNERGY).target).toBe(99 - fixedIdeal)
  })
})

// ── Archetype-aware quotas ────────────────────────────────────────────────────
describe('archetypeAdjustments', () => {
  it('returns {} for balanced / unknown / empty themes', () => {
    expect(archetypeAdjustments('')).toEqual({})
    expect(archetypeAdjustments('some-nonexistent-theme')).toEqual({})
  })

  it('matches known archetypes by slug', () => {
    expect(archetypeAdjustments('plus-1-plus-1-counters')[ROLE_DRAW]).toBe(1)
    expect(archetypeAdjustments('plus-1-plus-1-counters')[ROLE_WIPE]).toBe(-1)
    expect(archetypeAdjustments('spellslinger')[ROLE_DRAW]).toBe(2)
    expect(archetypeAdjustments('voltron')[ROLE_PROTECTION]).toBe(3)
    expect(archetypeAdjustments('lands-matter')[ROLE_LANDS]).toBe(2)
  })

  it('covers the widened archetype set', () => {
    expect(archetypeAdjustments('group-hug')[ROLE_WIPE]).toBe(1)
    expect(archetypeAdjustments('blink')[ROLE_REMOVAL]).toBe(1)
    expect(archetypeAdjustments('wheels')[ROLE_DRAW]).toBe(2)
    expect(archetypeAdjustments('artifacts')[ROLE_RAMP]).toBe(1)
    expect(archetypeAdjustments('mill')[ROLE_DRAW]).toBe(1)
    expect(archetypeAdjustments('theft')[ROLE_REMOVAL]).toBe(1)
    expect(archetypeAdjustments('elves')[ROLE_WIPE]).toBe(-1) // tribal
    expect(archetypeAdjustments('big-mana')[ROLE_RAMP]).toBe(2)
  })

  it('covers the newly-audited strategic shapes', () => {
    // Direct-damage family — removal doubles as reach, fewer wipes
    const burn = archetypeAdjustments('burn')
    expect(burn[ROLE_REMOVAL]).toBe(1)
    expect(burn[ROLE_WIPE]).toBe(-1)
    expect(archetypeAdjustments('group-slug')[ROLE_REMOVAL]).toBe(1)
    expect(archetypeAdjustments('pingers')[ROLE_REMOVAL]).toBe(1)
    // Monarch — draw engine you must defend
    const mon = archetypeAdjustments('monarch')
    expect(mon[ROLE_DRAW]).toBe(1)
    expect(mon[ROLE_REMOVAL]).toBe(1)
    // Extra turns — chain-and-protect finish
    const turns = archetypeAdjustments('extra-turns')
    expect(turns[ROLE_DRAW]).toBe(1)
    expect(turns[ROLE_PROTECTION]).toBe(1)
    // Extra combats — aggro/voltron finisher
    const combats = archetypeAdjustments('extra-combats')
    expect(combats[ROLE_PROTECTION]).toBe(1)
    expect(combats[ROLE_WIPE]).toBe(-1)
  })

  it('folds named themes into existing families', () => {
    expect(archetypeAdjustments('stompy')[ROLE_RAMP]).toBe(2)   // → big-mana
    expect(archetypeAdjustments('zoo')[ROLE_LANDS]).toBe(-1)    // → aggro
    expect(archetypeAdjustments('weenies')[ROLE_WIPE]).toBe(-1) // → go-wide/token
    expect(archetypeAdjustments('anthems')[ROLE_REMOVAL]).toBe(-1)
    expect(archetypeAdjustments('populate')[ROLE_WIPE]).toBe(-1)
  })

  it('group-slug does not collide with the group-hug rule', () => {
    // group-hug adds +1 wipe (defensive); group-slug must NOT — it's a damage plan
    expect(archetypeAdjustments('group-hug')[ROLE_WIPE]).toBe(1)
    expect(archetypeAdjustments('group-slug')[ROLE_WIPE]).toBe(-1)
  })

  it('classifies enchantress as a draw engine, not voltron', () => {
    const e = archetypeAdjustments('enchantress')
    expect(e[ROLE_DRAW]).toBe(2)
    expect(e[ROLE_PROTECTION]).toBe(1)   // engine protection, not voltron's +3
    expect(e[ROLE_WIPE]).toBeUndefined() // voltron's -2 wipe must not apply
  })

  it('does not misfire the +1/+1 counters rule on counterspell control', () => {
    // "control" wins first (earlier rule), so a control slug gets removal, not
    // the +1/+1-counter draw/wipe deltas.
    const c = archetypeAdjustments('control')
    expect(c[ROLE_REMOVAL]).toBe(2)
  })
})

describe('bracketAdjustments', () => {
  it('returns {} for null and the B3 baseline', () => {
    expect(bracketAdjustments(null)).toEqual({})
    expect(bracketAdjustments(3)).toEqual({})
  })
  it('shifts the whole template toward casual at low brackets', () => {
    const b1 = bracketAdjustments(1)
    expect(b1[ROLE_LANDS]).toBe(2)
    expect(b1[ROLE_RAMP]).toBe(-2)
    expect(b1[ROLE_WINCON]).toBe(2)
    expect(b1[ROLE_REMOVAL]).toBe(-2)
  })
  it('shifts toward competitive at high brackets', () => {
    const b4 = bracketAdjustments(4)
    expect(b4[ROLE_LANDS]).toBe(-2)
    expect(b4[ROLE_RAMP]).toBe(2)
    expect(b4[ROLE_REMOVAL]).toBe(2)
    expect(b4[ROLE_WINCON]).toBe(-2)
    expect(b4[ROLE_WIPE]).toBe(-1)
  })
})

describe('combineTemplateDeltas', () => {
  it('sums overlapping role deltas and passes through singletons', () => {
    const out = combineTemplateDeltas(
      { [ROLE_LANDS]: 2, [ROLE_RAMP]: 1 },
      { [ROLE_LANDS]: -2, [ROLE_DRAW]: 1 },
    )
    expect(out[ROLE_LANDS]).toBe(0)   // +2 archetype, -2 bracket cancel
    expect(out[ROLE_RAMP]).toBe(1)
    expect(out[ROLE_DRAW]).toBe(1)
  })
  it('tolerates null / empty maps', () => {
    expect(combineTemplateDeltas(null, {}, undefined)).toEqual({})
  })
  it('composes a B4 Landfall deck so its lands stay high', () => {
    const merged = combineTemplateDeltas(archetypeAdjustments('landfall'), bracketAdjustments(4))
    expect(merged[ROLE_LANDS]).toBe(0)  // +2 landfall, -2 bracket → net 0 (lands unchanged)
    expect(merged[ROLE_RAMP]).toBe(3)   // +1 landfall, +2 bracket
  })
})

describe('applyTemplateAdjustments', () => {
  it('returns the same template when there are no deltas', () => {
    expect(applyTemplateAdjustments(COMMANDER_TEMPLATE, {})).toBe(COMMANDER_TEMPLATE)
  })

  it('adjusts fixed-role ideals and leaves Synergy as remainder', () => {
    const out = applyTemplateAdjustments(COMMANDER_TEMPLATE, { [ROLE_PROTECTION]: 3, [ROLE_WIPE]: -2 })
    expect(out[ROLE_PROTECTION].ideal).toBe(COMMANDER_TEMPLATE[ROLE_PROTECTION].ideal + 3)
    expect(out[ROLE_WIPE].ideal).toBe(COMMANDER_TEMPLATE[ROLE_WIPE].ideal - 2)
    expect(out[ROLE_SYNERGY]).toBe('remainder')
    // untouched roles unchanged
    expect(out[ROLE_RAMP].ideal).toBe(COMMANDER_TEMPLATE[ROLE_RAMP].ideal)
  })

  it('clamps counts at 0 and keeps min <= ideal', () => {
    const out = applyTemplateAdjustments(COMMANDER_TEMPLATE, { [ROLE_WIPE]: -10 })
    expect(out[ROLE_WIPE].ideal).toBe(0)
    expect(out[ROLE_WIPE].min).toBe(0)
  })

  it('recomputes min when a delta drops ideal below the original min', () => {
    // Removal starts min 8 / ideal 10; -9 pushes ideal to 1, so min must drop
    // to keep min <= ideal rather than staying at the original 8.
    const out = applyTemplateAdjustments(COMMANDER_TEMPLATE, { [ROLE_REMOVAL]: -9 })
    expect(out[ROLE_REMOVAL].ideal).toBe(1)
    expect(out[ROLE_REMOVAL].min).toBe(0)
    expect(out[ROLE_REMOVAL].min).toBeLessThanOrEqual(out[ROLE_REMOVAL].ideal)
  })

  it('never drops the Lands ideal below the land floor', () => {
    // A big -lands shift (only reachable by stacking archetype + bracket) must
    // not gut the manabase — LAND_FLOOR (33) is the hard minimum.
    const out = applyTemplateAdjustments(COMMANDER_TEMPLATE, { [ROLE_LANDS]: -10 })
    expect(out[ROLE_LANDS].ideal).toBe(33)
  })

  it('flexes the Synergy remainder when fixed roles change', () => {
    // Removing 2 board-wipe slots should free 2 slots for Synergy.
    const base = analyzeBuildPlan({ commander: { name: 'C', color_identity: [] } })
    const baseSyn = base.roles.find(r => r.role === ROLE_SYNERGY).target
    const flexed = analyzeBuildPlan({
      commander: { name: 'C', color_identity: [] },
      template: applyTemplateAdjustments(COMMANDER_TEMPLATE, { [ROLE_WIPE]: -2 }),
    })
    expect(flexed.roles.find(r => r.role === ROLE_SYNERGY).target).toBe(baseSyn + 2)
  })
})

// ── bracketFlagFor ────────────────────────────────────────────────────────────
describe('bracketFlagFor', () => {
  const gc = new Set(['rhystic study', 'tergrid, god of fright'])

  it('flags Game Changers by name (incl. MDFC front face)', () => {
    expect(bracketFlagFor('Rhystic Study', null, gc)).toEqual({ label: 'Game Changer', level: 3 })
    // MDFC full name resolves via the front face stored in the set.
    expect(bracketFlagFor('Tergrid, God of Fright // Tergrid\'s Lantern', null, gc))
      .toEqual({ label: 'Game Changer', level: 3 })
  })

  it('flags mass land denial and extra turns from oracle text', () => {
    // December 2026: mass land denial is Unlimited-only.
    expect(bracketFlagFor('Armageddon', { oracle_text: 'Destroy all lands.' }, gc))
      .toEqual({ label: 'Land denial', level: 5 })
    expect(bracketFlagFor('Time Warp', { oracle_text: 'Target player takes an extra turn after this one.' }, gc))
      .toEqual({ label: 'Extra turn', level: 2 })
    expect(bracketFlagFor('Time Stretch', { oracle_text: 'Target player takes two extra turns after this one.' }, gc))
      .toEqual({ label: 'Extra turns', level: 4 })
  })

  it('flags Permanent Fast Mana above Clash, lands included', () => {
    const set = new Set(['ancient tomb', 'mana vault', 'mana drain'])
    expect(bracketFlagFor('Ancient Tomb', null, set)).toEqual({ label: 'Fast mana', level: 4 })
    expect(bracketFlagFor('Mana Vault', null, set)).toEqual({ label: 'Fast mana', level: 4 })
    // Mana Drain is a Game Changer but not fast mana.
    expect(bracketFlagFor('Mana Drain', null, set)).toEqual({ label: 'Game Changer', level: 3 })
  })

  it('returns null for ordinary cards and tolerates a missing GC set', () => {
    expect(bracketFlagFor('Llanowar Elves', { oracle_text: '{T}: Add {G}.' }, gc)).toBeNull()
    expect(bracketFlagFor('Rhystic Study', null, null)).toBeNull()
  })

  it('flags a back-face effect on an MDFC/transform card', () => {
    // Front face is a harmless creature; the back face is an Armageddon-style
    // land wipe. The top-level oracle text is the front face only.
    const sf = {
      oracle_text: 'Flying.',
      card_faces: [
        { type_line: 'Creature — Angel', oracle_text: 'Flying.' },
        { type_line: 'Sorcery', oracle_text: 'Destroy all lands.' },
      ],
    }
    expect(bracketFlagFor('Faceless Menace', sf, gc)).toEqual({ label: 'Land denial', level: 5 })
  })
})

// ── Face-aware text helpers (MDFC / split / transform) ────────────────────────
describe('faceOracleText / faceTypeLine', () => {
  it('merges every face plus the top-level fields', () => {
    const sf = {
      type_line: 'Instant',
      oracle_text: 'Your creatures gain indestructible.',
      card_faces: [
        { type_line: 'Instant', oracle_text: 'Your creatures gain indestructible.' },
        { type_line: 'Land', oracle_text: '{T}: Add {B}.' },
      ],
    }
    expect(faceTypeLine(sf).toLowerCase()).toContain('land')
    expect(faceOracleText(sf)).toContain('Add {B}')
  })

  it('falls back to the owned row when the sf entry is missing', () => {
    expect(faceTypeLine(null, { type_line: 'Land' })).toBe('Land')
    expect(faceOracleText(null, { oracle_text: '{T}: Add {G}.' })).toBe('{T}: Add {G}.')
  })
})

// ── Mana base ─────────────────────────────────────────────────────────────────
describe('producedColors', () => {
  it('reads basic land subtypes', () => {
    expect([...producedColors('', 'Basic Land — Forest')]).toEqual(['G'])
    expect([...producedColors('', 'Land — Plains Island')].sort()).toEqual(['U', 'W'])
  })

  it('reads "add" clauses including any-color and hybrids', () => {
    expect([...producedColors('{T}: Add one mana of any color.', 'Land')].sort())
      .toEqual(['B', 'G', 'R', 'U', 'W'])
    expect([...producedColors('{T}: Add {G} or {U}.', 'Land')].sort()).toEqual(['G', 'U'])
    expect([...producedColors('{T}: Add {W/U}.', 'Land')].sort()).toEqual(['U', 'W'])
  })

  it('ignores colorless-only producers', () => {
    expect([...producedColors('{T}: Add {C}{C}.', 'Artifact')]).toEqual([])
  })

  // Fetchlands never say "add", so reading only "add" clauses scored them zero.
  // In a real five-colour build that was ten of thirty-four lands counted as no
  // source of anything, which reported every single colour as short at once.
  describe('fetchlands count for what they fetch', () => {
    const fetch = types =>
      `{T}, Pay 1 life, Sacrifice this land: Search your library for a ${types} card, put it onto the battlefield, then shuffle.`

    it('credits both named basic types', () => {
      expect([...producedColors(fetch('Mountain or Plains'), 'Land')].sort()).toEqual(['R', 'W'])
      expect([...producedColors(fetch('Forest or Island'), 'Land')].sort()).toEqual(['G', 'U'])
      expect([...producedColors(fetch('Swamp or Forest'), 'Land')].sort()).toEqual(['B', 'G'])
    })

    it('credits all five for a generic basic-land fetch', () => {
      // Evolving Wilds / Fabled Passage: whichever basics the deck actually runs.
      expect([...producedColors(
        '{T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.',
        'Land',
      )].sort()).toEqual(['B', 'G', 'R', 'U', 'W'])
    })

    it('does not credit spells that fetch lands', () => {
      // Farseek and Path to Exile match the same wording and are not sources.
      expect([...producedColors(
        'Search your library for a Plains, Island, Swamp, or Mountain card, put it onto the battlefield tapped, then shuffle.',
        'Sorcery',
      )]).toEqual([])
      expect([...producedColors(
        'Exile target creature. Its controller may search their library for a basic land card, put that card onto the battlefield tapped, then shuffle.',
        'Instant',
      )]).toEqual([])
    })

    it('does not credit a land that searches for something other than a land', () => {
      expect([...producedColors(
        '{4}, {T}, Sacrifice this land: Search your library for a Dragon card, reveal it, put it into your hand, then shuffle.',
        'Land',
      )]).toEqual([])
    })

    it('still reads a dual land that also fetches', () => {
      // Fetch credit is additive, never a replacement for the "add" clauses.
      expect([...producedColors(
        `({T}: Add {B} or {R}.)\n${fetch('Swamp or Mountain')}`,
        'Land — Swamp Mountain',
      )].sort()).toEqual(['B', 'R'])
    })
  })
})

describe('isManaSource', () => {
  it('treats any land as a source', () => {
    expect(isManaSource('', 'Basic Land — Island')).toBe(true)
  })
  it('treats tap-for-mana permanents as sources but not rituals', () => {
    expect(isManaSource('{T}: Add {G}.', 'Creature — Elf Druid')).toBe(true)
    expect(isManaSource('Add {B}{B}{B}.', 'Instant')).toBe(false) // Dark Ritual: no {T}
  })
})

describe('countManaSources', () => {
  it('counts colored sources and lands across the deck', () => {
    const cards = [
      { scryfall_id: 'a', qty: 1 },
      { scryfall_id: 'b', qty: 1 },
      { scryfall_id: 'c', qty: 1 },
    ]
    const sfMap = {
      a: { type_line: 'Basic Land — Forest', oracle_text: '' },
      b: { type_line: 'Land', oracle_text: '{T}: Add one mana of any color.' },
      c: { type_line: 'Creature — Elf Druid', oracle_text: '{T}: Add {G}.' },
    }
    const out = countManaSources(cards, sfMap)
    expect(out.lands).toBe(2)          // Forest + the any-color land
    expect(out.G).toBe(3)              // forest, any-color land, elf
    expect(out.W).toBe(1)              // any-color land only
  })

  it('credits the land back face of a spell//land MDFC', () => {
    // e.g. Malakir Rebirth // Malakir Mire — front is an Instant, back is a
    // Swamp-like land that taps for {B}. Front-face-only reads would miss it.
    const cards = [{ scryfall_id: 'm', qty: 1 }]
    const sfMap = {
      m: {
        type_line: 'Instant',
        oracle_text: 'Choose target creature you control.',
        card_faces: [
          { type_line: 'Instant', oracle_text: 'Choose target creature you control.' },
          { type_line: 'Land', oracle_text: '{T}: Add {B}.' },
        ],
      },
    }
    const out = countManaSources(cards, sfMap)
    expect(out.lands).toBe(1)
    expect(out.B).toBe(1)
  })
})

// ── Combo inclusion by bracket ────────────────────────────────────────────────
describe('comboFitsBracket', () => {
  it('allows any combo at Any / Bracket 4+ (incl. fast 2-card)', () => {
    expect(comboFitsBracket(2, null)).toBe(true)
    expect(comboFitsBracket(2, 4)).toBe(true)
    expect(comboFitsBracket(3, 5)).toBe(true)
  })
  it('at Bracket 3 allows only 3+ card combos', () => {
    expect(comboFitsBracket(2, 3)).toBe(false)
    expect(comboFitsBracket(3, 3)).toBe(true)
    expect(comboFitsBracket(4, 3)).toBe(true)
  })
  it('suggests no combos at Bracket ≤ 2', () => {
    expect(comboFitsBracket(2, 2)).toBe(false)
    expect(comboFitsBracket(3, 2)).toBe(false)
    expect(comboFitsBracket(4, 1)).toBe(false)
  })
})

describe('comboInColorIdentity', () => {
  // Regression: the auto-fill combo pass was landing combos outside the
  // commander's colors (Spellbook's "by adding colors" group leaks in), adding
  // uncastable pieces. Only combos whose identity ⊆ commander's are addable.
  it('accepts a combo within the commander colors', () => {
    expect(comboInColorIdentity({ identity: 'wu' }, ['W', 'U', 'B'])).toBe(true)
    expect(comboInColorIdentity({ identity: 'W' }, ['W'])).toBe(true)
  })
  it('rejects a combo needing a color outside the commander', () => {
    expect(comboInColorIdentity({ identity: 'wu' }, ['W'])).toBe(false)
    expect(comboInColorIdentity({ identity: 'r' }, ['W', 'U'])).toBe(false)
  })
  it('always accepts colorless combos', () => {
    expect(comboInColorIdentity({ identity: 'c' }, [])).toBe(true)
    expect(comboInColorIdentity({ identity: '' }, ['G'])).toBe(true)
    expect(comboInColorIdentity({}, ['W'])).toBe(true)
  })
  it('is case-insensitive on both sides', () => {
    expect(comboInColorIdentity({ identity: 'WU' }, ['w', 'u'])).toBe(true)
  })
})

// ── Mana curve targeting ──────────────────────────────────────────────────────
describe('mana curve targeting', () => {
  it('archetypeTargetAvgCmc: aggro is low, ramp is high, default middling', () => {
    expect(archetypeTargetAvgCmc('aggro')).toBeLessThan(3)
    expect(archetypeTargetAvgCmc('landfall')).toBeGreaterThan(3.4)
    expect(archetypeTargetAvgCmc('')).toBe(3.2)
    expect(archetypeTargetAvgCmc('some-unknown-theme')).toBe(3.2)
  })

  it('edhrecTargetAvgCmc: inclusion-weighted nonland mean, null when sparse', () => {
    const sparse = { categories: [{ cards: [{ cmc: 2, inclusion: 100, type: 'Creature' }] }] }
    expect(edhrecTargetAvgCmc(sparse)).toBeNull() // < 15 nonland cardviews

    const cards = []
    for (let i = 0; i < 20; i++) cards.push({ cmc: 2, inclusion: 100, type: 'Creature' })
    cards.push({ cmc: 8, inclusion: 100, type: 'Creature' })       // one expensive card
    cards.push({ cmc: 0, inclusion: 100, type: 'Land' })           // lands excluded
    const avg = edhrecTargetAvgCmc({ categories: [{ cards }] })
    // (20×2 + 8) / 21 ≈ 2.29 — the land is ignored.
    expect(avg).toBeCloseTo(48 / 21, 2)
  })

  it('edhrecTargetAvgCmc: null when the payload carries no cmc (EDHREC dropped it)', () => {
    // Modern EDHREC commander pages have plenty of cardviews but no per-card cmc,
    // which used to yield a target of 0 (every deck flagged "high curve").
    const cards = []
    for (let i = 0; i < 20; i++) cards.push({ cmc: 0, inclusion: 100, type: 'Creature' })
    expect(edhrecTargetAvgCmc({ categories: [{ cards }] })).toBeNull()
  })

  it('planTargetAvgCmc: EDHREC data wins, archetype is the fallback', () => {
    const cards = []
    for (let i = 0; i < 16; i++) cards.push({ cmc: 3, inclusion: 50, type: 'Creature' })
    expect(planTargetAvgCmc({ categories: [{ cards }] }, 'aggro')).toBeCloseTo(3, 5)
    expect(planTargetAvgCmc(null, 'aggro')).toBe(archetypeTargetAvgCmc('aggro'))
  })

  it('deckAvgCmc: nonland mean weighted by qty, commander excluded', () => {
    const deck = [
      { scryfall_id: 'cmd', is_commander: true },
      { scryfall_id: 'a', qty: 2 },
      { scryfall_id: 'b', qty: 1 },
      { scryfall_id: 'l', qty: 5 },
    ]
    const sfMap = {
      cmd: { cmc: 6, type_line: 'Legendary Creature' },
      a: { cmc: 2, type_line: 'Creature' },
      b: { cmc: 5, type_line: 'Sorcery' },
      l: { cmc: 0, type_line: 'Basic Land — Forest' },
    }
    // (2×2 + 5) / 3 = 3
    expect(deckAvgCmc(deck, sfMap)).toBeCloseTo(3, 5)
    expect(deckAvgCmc([{ scryfall_id: 'l' }], sfMap)).toBeNull() // all-land
  })

  it('curveVerdict: banded high/on/low', () => {
    expect(curveVerdict(3.9, 3.2).status).toBe('high')
    expect(curveVerdict(2.4, 3.2).status).toBe('low')
    expect(curveVerdict(3.3, 3.2).status).toBe('on')
    expect(curveVerdict(null, 3.2).status).toBe('on') // no data → neutral
  })
})

// ── Basic land split ──────────────────────────────────────────────────────────
describe('recommendedBasicCount', () => {
  it('drops as the color count rises', () => {
    expect(recommendedBasicCount(0)).toBe(0)
    expect(recommendedBasicCount(1)).toBe(28)
    expect(recommendedBasicCount(2)).toBe(13)
    expect(recommendedBasicCount(3)).toBe(9)
    expect(recommendedBasicCount(4)).toBe(5)
    expect(recommendedBasicCount(5)).toBe(3)
  })
})

describe('countColorPips', () => {
  it('counts colored mana symbols across nonland cards, skipping lands', () => {
    const { ownedCards, sfMap } = assemble([
      makeCard('Spell A', { type: 'Sorcery', mana_cost: '{2}{G}{G}' }),
      makeCard('Spell B', { type: 'Instant', mana_cost: '{W}{U}' }),
      makeCard('A Land', { type: 'Land', mana_cost: '' }),
    ])
    expect(countColorPips(ownedCards, sfMap)).toEqual({ W: 1, U: 1, B: 0, R: 0, G: 2 })
  })

  it('counts a hybrid pip toward both halves', () => {
    const { ownedCards, sfMap } = assemble([
      makeCard('Hybrid', { type: 'Creature', mana_cost: '{W/U}' }),
    ])
    expect(countColorPips(ownedCards, sfMap)).toMatchObject({ W: 1, U: 1 })
  })
})

describe('planBasicLands', () => {
  it('fills the whole land target for a mono-color deck', () => {
    const { ownedCards, sfMap } = assemble([makeCard('Bear', { type: 'Creature', mana_cost: '{1}{G}' })])
    const { counts, total } = planBasicLands({ deckCards: ownedCards, sfMap, colors: ['G'], landTarget: 37 })
    expect(total).toBe(37)
    expect(counts).toEqual({ Forest: 37 })
  })

  it('splits basics by pip demand and sums to exactly the needed count', () => {
    const { ownedCards, sfMap } = assemble([
      makeCard('W heavy', { type: 'Creature', mana_cost: '{W}{W}{W}{W}{W}{W}{W}' }),
      makeCard('U light', { type: 'Instant', mana_cost: '{U}{U}{U}' }),
    ])
    const { counts, total } = planBasicLands({ deckCards: ownedCards, sfMap, colors: ['W', 'U'], landTarget: 10 })
    expect(total).toBe(10)
    expect(counts).toEqual({ Plains: 7, Island: 3 })
  })

  it('subtracts lands already in the deck (additive top-up)', () => {
    const cards = [
      makeCard('Forest pip', { type: 'Sorcery', mana_cost: '{G}' }),
      makeCard('Dual', { type: 'Land', qty: 30 }),
    ]
    const { ownedCards, sfMap } = assemble(cards)
    const { total } = planBasicLands({ deckCards: ownedCards, sfMap, colors: ['G'], landTarget: 37 })
    expect(total).toBe(7) // 37 - 30 nonbasic lands
  })

  it('even-splits when there is no pip data', () => {
    const { ownedCards, sfMap } = assemble([makeCard('Colorless', { type: 'Artifact', mana_cost: '{4}' })])
    const { counts } = planBasicLands({ deckCards: ownedCards, sfMap, colors: ['W', 'B'], landTarget: 4 })
    expect(counts).toEqual({ Plains: 2, Swamp: 2 })
  })

  it('returns nothing for a colorless identity or a met target', () => {
    const { ownedCards, sfMap } = assemble([makeCard('X', { type: 'Land', qty: 40 })])
    expect(planBasicLands({ deckCards: ownedCards, sfMap, colors: [], landTarget: 37 })).toEqual({ counts: {}, total: 0 })
    expect(planBasicLands({ deckCards: ownedCards, sfMap, colors: ['G'], landTarget: 37 })).toEqual({ counts: {}, total: 0 })
  })

  it('closes Karsten shortfalls before pip weighting', () => {
    // W is pip-heavier but already at its source target (20 Plains ≥ the 15
    // that a {4}{W} five-drop wants); U is far below the 30 a {U}{U} two-drop
    // wants. Every added basic must be an Island despite W's pip lead.
    const { ownedCards, sfMap } = assemble([
      makeCard('Angel', { type: 'Creature', mana_cost: '{4}{W}', cmc: 5 }),
      makeCard('Sunblade', { type: 'Creature', mana_cost: '{4}{W}', cmc: 5 }),
      makeCard('Counterspell', { type: 'Instant', mana_cost: '{U}{U}', cmc: 2 }),
      makeCard('Plains', { type: 'Basic Land — Plains', qty: 20 }),
    ])
    const { counts, total } = planBasicLands({ deckCards: ownedCards, sfMap, colors: ['W', 'U'], landTarget: 24 })
    expect(total).toBe(4)
    expect(counts).toEqual({ Island: 4 })
  })

  it('falls back to pip weights once every shortfall is closed', () => {
    // Both colors comfortably above their 1-pip targets → phase 1 adds
    // nothing, so the split follows pip demand (3 W pips vs 1 U pip).
    const { ownedCards, sfMap } = assemble([
      makeCard('W spell', { type: 'Sorcery', mana_cost: '{4}{W}', cmc: 5 }),
      makeCard('W spell 2', { type: 'Sorcery', mana_cost: '{4}{W}', cmc: 5 }),
      makeCard('W spell 3', { type: 'Sorcery', mana_cost: '{4}{W}', cmc: 5 }),
      makeCard('U spell', { type: 'Instant', mana_cost: '{4}{U}', cmc: 5 }),
      makeCard('Plains', { type: 'Basic Land — Plains', qty: 18 }),
      makeCard('Island', { type: 'Basic Land — Island', qty: 18 }),
    ])
    const { counts, total } = planBasicLands({ deckCards: ownedCards, sfMap, colors: ['W', 'U'], landTarget: 40 })
    expect(total).toBe(4)
    expect(counts).toEqual({ Plains: 3, Island: 1 })
  })
})

describe('describeAutoFillShortfall', () => {
  const role = (name, candidates = [], upgrades = []) => ({
    role: name,
    ownedCandidates: candidates.map(n => ({ name: n })),
    __upgrades: upgrades.map(n => ({ name: n })),
  })
  const upgradesFor = r => r.__upgrades || []

  // The case that produced the original report: a user with no collection, on a
  // commander EDHREC returned nothing for. Both pools empty, so the deck could
  // not be finished and nothing on screen said why.
  it('blames missing recommendation data when no source has anything', () => {
    const res = describeAutoFillShortfall({ roles: [role('Ramp'), role('Removal')], upgradesFor })
    expect(res.pool).toBe(0)
    expect(res.cause).toMatch(/no recommendation data/i)
  })

  it('blames an empty collection on the binders source', () => {
    const res = describeAutoFillShortfall({ roles: [role('Ramp', [], ['Sol Ring'])], owned: true, upgradesFor })
    expect(res.pool).toBe(0)
    expect(res.cause).toMatch(/no cards in your collection/i)
  })

  it('names the budget when it is what rejected the candidates', () => {
    const res = describeAutoFillShortfall({
      roles: [role('Ramp', [], ['Mana Crypt', 'Chrome Mox'])],
      upgradesFor,
      isOverBudget: () => true,
      budgetLabel: '≤ €5',
    })
    expect(res.filtered).toBe(2)
    expect(res.cause).toBe('2 candidates are ruled out by your ≤ €5 per-card budget — widening it will find more.')
  })

  it('uses the whole budget phrase when one is given (total budget)', () => {
    const res = describeAutoFillShortfall({
      roles: [role('Ramp', [], ['Mana Crypt'])],
      upgradesFor,
      isOverBudget: () => true,
      budgetPhrase: 'your ≤ €25 total budget',
    })
    expect(res.cause).toBe('1 candidate is ruled out by your ≤ €25 total budget — widening it will find more.')
  })

  it('names both gates when both rejected something', () => {
    const res = describeAutoFillShortfall({
      roles: [role('Ramp', [], ['Mana Crypt', 'Thassa\'s Oracle'])],
      upgradesFor,
      isOverBudget: c => c.name === 'Mana Crypt',
      isOverBracket: c => c.name === 'Thassa\'s Oracle',
      budgetLabel: '≤ €5',
      bracketLabel: 'Bracket 2',
    })
    expect(res.cause).toMatch(/your ≤ €5 per-card budget and the Bracket 2 limit/)
    expect(res.cause).toMatch(/widening either/)
  })

  // A card over both gates is one card the user cannot have, not two. Counting
  // it twice would report more rejections than there are candidates.
  it('counts a candidate rejected by both gates once', () => {
    const res = describeAutoFillShortfall({
      roles: [role('Ramp', [], ['Mana Crypt'])],
      upgradesFor,
      isOverBudget: () => true,
      isOverBracket: () => true,
      budgetLabel: '≤ €5',
      bracketLabel: 'Bracket 2',
    })
    expect(res.pool).toBe(1)
    expect(res.filtered).toBe(1)
  })

  // Nothing was filtered and the pool was non-empty: the candidates are simply
  // already in the deck. Saying "your filters ruled them out" here would send
  // the user to widen a budget that is not the problem.
  it('does not blame filters when nothing was filtered', () => {
    const res = describeAutoFillShortfall({ roles: [role('Ramp', [], ['Sol Ring'])], upgradesFor })
    expect(res.filtered).toBe(0)
    expect(res.cause).toMatch(/already in this deck/i)
    expect(res.cause).not.toMatch(/budget|bracket/i)
  })

  it('counts a candidate offered by several roles once', () => {
    const res = describeAutoFillShortfall({
      roles: [role('Ramp', [], ['Sol Ring']), role('Synergy', [], ['Sol Ring'])],
      upgradesFor,
    })
    expect(res.pool).toBe(1)
  })
})

describe('basicsForAutoFill', () => {
  it('passes planBasicLands through untouched when it fits the open slots', () => {
    const { ownedCards, sfMap } = assemble([makeCard('Bear', { type: 'Creature', mana_cost: '{1}{G}' })])
    // 10 basics wanted, 20 open slots → no cap.
    const res = basicsForAutoFill({ deckCards: ownedCards, sfMap, colors: ['G'], landTarget: 10, openSlots: 20 })
    expect(res.total).toBe(10)
    expect(res.counts).toEqual({ Forest: 10 })
  })

  it('caps the basics top-up to the open slots (DFC land over-count → never past 100)', () => {
    // A DFC land counted as a nonland by type_line: the land-target math wants
    // more basics than there are open slots. The cap pins the total to the slots
    // so the deck lands at exactly deckSize instead of overshooting to 101.
    const { ownedCards, sfMap } = assemble([makeCard('Elf', { type: 'Creature', mana_cost: '{G}' })])
    const res = basicsForAutoFill({ deckCards: ownedCards, sfMap, colors: ['G'], landTarget: 37, openSlots: 1 })
    expect(res.total).toBe(1)
    expect(res.counts).toEqual({ Forest: 1 })
  })

  it('adds nothing when there are no open slots', () => {
    const { ownedCards, sfMap } = assemble([makeCard('Elf', { type: 'Creature', mana_cost: '{G}' })])
    const res = basicsForAutoFill({ deckCards: ownedCards, sfMap, colors: ['G'], landTarget: 37, openSlots: 0 })
    expect(res).toEqual({ counts: {}, total: 0 })
  })

  it('keeps the shortfall-first color split when capping', () => {
    // U is far below its Karsten target, W is met; only 2 slots are open even
    // though the land target wants more. Both basics must be Islands.
    const { ownedCards, sfMap } = assemble([
      makeCard('Angel', { type: 'Creature', mana_cost: '{4}{W}', cmc: 5 }),
      makeCard('Counterspell', { type: 'Instant', mana_cost: '{U}{U}', cmc: 2 }),
      makeCard('Plains', { type: 'Basic Land — Plains', qty: 20 }),
    ])
    const res = basicsForAutoFill({ deckCards: ownedCards, sfMap, colors: ['W', 'U'], landTarget: 24, openSlots: 2 })
    expect(res.total).toBe(2)
    expect(res.counts).toEqual({ Island: 2 })
  })
})

describe('isBasicLandName', () => {
  it('recognizes every basic, including Wastes and Snow-Covered variants', () => {
    expect(isBasicLandName('Forest')).toBe(true)
    expect(isBasicLandName('island')).toBe(true)
    expect(isBasicLandName('Wastes')).toBe(true)
    expect(isBasicLandName('Snow-Covered Swamp')).toBe(true)
    expect(isBasicLandName('Reliquary Tower')).toBe(false)
    expect(isBasicLandName('')).toBe(false)
  })
})

// ── EDHREC inclusion percentage ───────────────────────────────────────────────
describe('edhrecInclusionPct', () => {
  it('converts a raw deck count to a percentage using the denominator', () => {
    expect(edhrecInclusionPct({ inclusion: 9000, potentialDecks: 10000 })).toBe(90)
  })
  it('caps at 100', () => {
    expect(edhrecInclusionPct({ inclusion: 11000, potentialDecks: 10000 })).toBe(100)
  })
  it('falls back to the raw value when the denominator is missing', () => {
    expect(edhrecInclusionPct({ inclusion: 42 })).toBe(42)
    expect(edhrecInclusionPct({})).toBe(0)
  })
})

// ── Recommander augmentation ──────────────────────────────────────────────────
describe('attachRecommenderUpgrades', () => {
  const basePlan = () => {
    const { ownedCards, sfMap } = assemble([
      makeCard('Llanowar Elves', { oracle: '{T}: Add {G}.', type: 'Creature — Elf Druid' }),
    ])
    return analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: ['G'] }, ownedCards, sfMap })
  }

  it('classifies a rec by oracle text into a separate recommenderUpgrades list', () => {
    const plan = basePlan()
    const recRows = [
      { name: 'Harmonize', type_line: 'Sorcery', oracle_text: 'Draw three cards.', cmc: 4, image: 'harm.jpg', score: 0.82 },
    ]
    const out = attachRecommenderUpgrades(plan, recRows)
    const draw = role(out, ROLE_DRAW).recommenderUpgrades.find(u => u.name === 'Harmonize')
    expect(draw).toBeTruthy()
    expect(draw.image).toBe('harm.jpg')
    expect(draw.source).toBe('recommander')
    // It does NOT pollute the EDHREC list.
    expect(role(out, ROLE_DRAW).edhrecUpgrades.map(u => u.name)).not.toContain('Harmonize')
  })

  it('skips owned cards and de-dupes itself', () => {
    const plan = basePlan()
    const recRows = [
      { name: 'Llanowar Elves', type_line: 'Creature — Elf Druid', oracle_text: '{T}: Add {G}.', score: 0.9 }, // owned
      { name: 'Beast Whisperer', type_line: 'Creature — Elf', oracle_text: 'Whenever you cast a creature spell, draw a card.', score: 0.7 },
      { name: 'Beast Whisperer', type_line: 'Creature — Elf', oracle_text: 'Whenever you cast a creature spell, draw a card.', score: 0.7 }, // dupe
    ]
    const out = attachRecommenderUpgrades(plan, recRows)
    const names = (role(out, ROLE_DRAW).recommenderUpgrades || []).map(u => u.name)
    expect(names).not.toContain('Llanowar Elves')
    expect(names.filter(n => n === 'Beast Whisperer')).toHaveLength(1)
  })

  it('returns the plan unchanged when there are no rec rows', () => {
    const plan = basePlan()
    expect(attachRecommenderUpgrades(plan, [])).toBe(plan)
    expect(attachRecommenderUpgrades(plan, null)).toBe(plan)
  })

  it('skips an owned DFC recommended by its front-face name', () => {
    // Owned rows carry the full "Front // Back" name; rec feeds may name the
    // same card by front face only. It must still count as owned.
    const { ownedCards, sfMap } = assemble([
      makeCard('Jugan Defends the Temple // Remnant of the Rising Star', {
        oracle: 'Create a 1/1 green Human Monk creature token.', type: 'Enchantment — Saga',
      }),
    ])
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: ['G'] }, ownedCards, sfMap })
    const recRows = [
      { name: 'Jugan Defends the Temple', type_line: 'Enchantment — Saga', oracle_text: 'Create a token.', score: 0.9 },
    ]
    const out = attachRecommenderUpgrades(plan, recRows)
    const allRecs = (out.roles || []).flatMap(r => r.recommenderUpgrades || [])
    expect(allRecs.map(u => u.name)).not.toContain('Jugan Defends the Temple')
  })
})

describe('recRank', () => {
  it('caps recommander scores at RECOMMANDER_RANK_SCALE so consensus staples outrank co-occurrence picks', () => {
    expect(recRank({ score: 1 })).toBe(RECOMMANDER_RANK_SCALE)
    expect(recRank({ score: 0.9 })).toBe(Math.round(0.9 * RECOMMANDER_RANK_SCALE))
    // a 65%-inclusion EDHREC staple beats even a perfect recommander score
    expect(recRank({ edhrecInclusion: 65 })).toBeGreaterThan(recRank({ score: 1 }))
  })
  it('still takes the stronger of the two signals per card', () => {
    expect(recRank({ edhrecInclusion: 70, score: 0.5 })).toBe(70)
    expect(recRank({ edhrecInclusion: 10, score: 0.5 })).toBe(Math.round(0.5 * RECOMMANDER_RANK_SCALE))
    expect(recRank({})).toBe(0)
    expect(recRank(null)).toBe(0)
  })
})

describe('selectUpgrades', () => {
  const role = {
    gap: 4,
    edhrecUpgrades: [{ name: 'Cultivate', cmc: 3, edhrecInclusion: 90 }],
    recommenderUpgrades: [{ name: 'Harmonize', cmc: 4, score: 0.8 }, { name: 'Cultivate', cmc: 3, score: 0.5 }],
  }
  it('returns only the chosen source', () => {
    expect(selectUpgrades(role, 'edhrec').map(u => u.name)).toEqual(['Cultivate'])
    expect(selectUpgrades(role, 'recommander').map(u => u.name)).toEqual(['Harmonize', 'Cultivate'])
  })
  it('merges and de-dupes for "both", keeping the EDHREC entry', () => {
    const both = selectUpgrades(role, 'both')
    expect(both.filter(u => u.name === 'Cultivate')).toHaveLength(1)
    expect(both.find(u => u.name === 'Cultivate').edhrecInclusion).toBe(90) // kept the EDHREC one
    expect(both.map(u => u.name)).toContain('Harmonize')
  })
  it('honors an explicit limit (display cap vs deep auto-fill pool)', () => {
    const deep = { gap: 0, edhrecUpgrades: Array.from({ length: 100 }, (_, i) => ({ name: `U${i}`, cmc: 2, edhrecInclusion: 100 - i })) }
    expect(selectUpgrades(deep, 'edhrec')).toHaveLength(upgradeDisplayLimit(0)) // 24 display cap
    expect(selectUpgrades(deep, 'edhrec', Infinity)).toHaveLength(100)          // full pool for auto-fill
    expect(selectUpgrades(deep, 'edhrec', 5)).toHaveLength(5)
  })
})

describe('rankOverallRecommendations', () => {
  it('includes owned and unowned cards and ranks them without an ownership preference', () => {
    const ranked = rankOverallRecommendations({
      ownedCandidates: [{ name: 'Owned Role Player', cmc: 2, edhrecInclusion: 20 }],
      upgrades: [
        { name: 'Best Staple', cmc: 4, edhrecInclusion: 80 },
        { name: 'Small Upgrade', cmc: 3, edhrecInclusion: 10 },
      ],
    })

    expect(ranked.map(({ cand, owned }) => [cand.name, owned])).toEqual([
      ['Best Staple', false],
      ['Owned Role Player', true],
      ['Small Upgrade', false],
    ])
  })

  it('uses the same curve-aware near-tie ordering as top-recommendations auto-fill', () => {
    const ranked = rankOverallRecommendations({
      ownedCandidates: [{ name: 'Owned Six Drop', cmc: 6, edhrecInclusion: 42 }],
      upgrades: [{ name: 'Unowned Two Drop', cmc: 2, edhrecInclusion: 41 }],
      targetCmc: 3,
      curveStatus: 'high',
    })

    expect(ranked.map(({ cand }) => cand.name)).toEqual(['Unowned Two Drop', 'Owned Six Drop'])
  })
})

describe('upgrade pool sizing', () => {
  it('retained pool is always deeper than the display cap', () => {
    for (const gap of [0, 5, 11, 20, 40]) {
      expect(upgradePoolDepth(gap)).toBeGreaterThan(upgradeDisplayLimit(gap))
    }
  })
  it('display cap grows with the gap but floors at 24', () => {
    expect(upgradeDisplayLimit(0)).toBe(24)
    expect(upgradeDisplayLimit(30)).toBe(38)
  })
  it('pool depth is bounded so a huge page cannot bloat state', () => {
    expect(upgradePoolDepth(1000)).toBeLessThanOrEqual(150)
  })
})

// ── Cut helper ────────────────────────────────────────────────────────────────
describe('analyzeCut', () => {
  const plan = {
    deckSize: 100,
    roles: [
      { role: ROLE_RAMP, target: 10 },
      { role: ROLE_LANDS, target: 37 },
      { role: ROLE_SYNERGY, target: 12 },
    ],
  }
  // 103-card deck: 3 over. All ramp, with distinct inclusion so the ranking is
  // deterministic.
  const deck = [
    { id: 'cmd', name: 'Cmd', is_commander: true },
    ...Array.from({ length: 66 }, (_, i) => ({ id: `r${i}`, name: `Rock ${i}`, qty: 1 })),
    ...Array.from({ length: 36 }, (_, i) => ({ id: `l${i}`, name: `Nonbasic ${i}`, qty: 1 })),
  ]
  // Each card keyed to its own scryfall entry so lands read as lands.
  const deckWithSf = deck.map(dc => ({ ...dc, scryfall_id: dc.id }))
  const sf = {}
  for (const dc of deckWithSf) sf[dc.id] = { type_line: dc.name.startsWith('Nonbasic') ? 'Land' : 'Artifact' }

  const base = {
    plan, deckCards: deckWithSf, sfMap: sf,
    lockedIds: new Set(),
    roleOf: dc => (dc.name.startsWith('Nonbasic') ? ROLE_LANDS : ROLE_RAMP),
    inclusionOf: name => Number(name.split(' ')[1]) || 0,
  }

  it('recommends exactly the overage and never the commander', () => {
    const out = analyzeCut({ ...base, totalCards: 103 })
    expect(out.over).toBe(3)
    expect(out.recommended).toHaveLength(3)
    expect(out.recommended.some(c => c.id === 'cmd')).toBe(false)
  })

  it('returns an empty recommendation when at/under size', () => {
    const out = analyzeCut({ ...base, totalCards: 100 })
    expect(out.over).toBe(0)
    expect(out.recommended).toEqual([])
  })

  it('classifies nothing at all when the deck is not over size', () => {
    // This memo reruns on every deck change and the deck is normally AT size,
    // so the expensive per-card work (roleOf, and the injected strengthOf, which
    // is a full scoreCandidate) must not run just to be thrown away.
    let roleCalls = 0
    let strengthCalls = 0
    analyzeCut({
      ...base,
      totalCards: 100,
      roleOf: dc => { roleCalls++; return base.roleOf(dc) },
      strengthOf: () => { strengthCalls++; return 0 },
    })
    expect(roleCalls).toBe(0)
    expect(strengthCalls).toBe(0)
  })

  it('excludes locked ids from recommendations', () => {
    const lockedIds = new Set(Array.from({ length: 66 }, (_, i) => `r${i}`))
    const out = analyzeCut({ ...base, totalCards: 103, lockedIds })
    // Only lands remain eligible, and only when over the land target (36 > 37 is
    // false here → landOver 0), so nothing nonland is left to cut.
    expect(out.recommended.every(c => !lockedIds.has(c.id))).toBe(true)
  })

  it('returns null without a plan', () => {
    expect(analyzeCut({ ...base, plan: null, totalCards: 103 })).toBeNull()
  })

  it('covers the overage by copies, not rows, when a candidate holds qty > 1', () => {
    // Rock 0 is the most-cuttable candidate (lowest inclusion) and now holds
    // 2 copies: 1 cmd + 67 rock copies + 36 lands = 104 → over 4. Cutting a row
    // removes all its copies, so r0 (2) + r1 + r2 covers 4 with only 3 rows —
    // the old row-count slice would have cut a 4th row (5 copies, deck at 99).
    const deckCards = deckWithSf.map(dc => (dc.id === 'r0' ? { ...dc, qty: 2 } : dc))
    const out = analyzeCut({ ...base, deckCards, totalCards: 104 })
    expect(out.over).toBe(4)
    expect(out.recommended.map(c => c.id)).toEqual(['r0', 'r1', 'r2'])
    const copies = out.recommended.reduce((s, c) => s + (c.qty || 1), 0)
    expect(copies).toBe(4)
    // "Also consider" continues after the recommended rows, not after row #4.
    expect(out.extra[0]?.id).toBe('r3')
  })

  // ── Tiers ───────────────────────────────────────────────────────────────────
  // A small, readable deck: 8 Ramp (target 10, so NOT over) and 6 Synergy
  // (target 12, also not over) — nothing is EXCESS unless a test makes it so.
  const tierPlan = {
    deckSize: 14,
    roles: [{ role: ROLE_RAMP, target: 4 }, { role: ROLE_SYNERGY, target: 4 }],
  }
  const tierDeck = [
    { id: 'cmd', name: 'Cmd', is_commander: true },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `ramp${i}`, name: `Ramp ${i * 10}`, qty: 1 })),
    ...Array.from({ length: 6 }, (_, i) => ({ id: `syn${i}`, name: `Syn ${i * 10}`, qty: 1 })),
  ]
  const tierBase = {
    plan: tierPlan,
    deckCards: tierDeck,
    sfMap: {},
    lockedIds: new Set(),
    roleOf: dc => (dc.name.startsWith('Ramp') ? ROLE_RAMP : ROLE_SYNERGY),
    // "Ramp 30" → 30. Ramp 0 / Syn 0 are the weakest of their category.
    inclusionOf: name => Number(name.split(' ')[1]) || 0,
  }

  it('benches a card only when the bench is clearly better, not merely better', () => {
    // The weakest Ramp card sits at strength 0. A replacement at 5 is inside
    // RANK_BUCKET (6) — a tie as far as the ranking is concerned — so it must
    // NOT be benched. At 6 the gap is exactly the bucket and it is.
    const benchedIn = strength => analyzeCut({
      ...tierBase, totalCards: 20,
      benchFor: role => (role === ROLE_RAMP ? [{ name: 'Bench', strength }] : null),
    }).recommended.concat().filter(c => c.tier === CUT_TIER.BENCHED).map(c => c.name)
    expect(benchedIn(5)).not.toContain('Ramp 0')
    expect(benchedIn(6)).toContain('Ramp 0')
  })

  it('puts benched cards ahead of everything else, however strong they are', () => {
    // Six replacements for Synergy, so all six Synergy cards can be benched and
    // no Ramp card is. Syn 50 is then the strongest benched card and Ramp 0 the
    // weakest card in the whole deck — and Syn 50 must still be suggested first.
    // Score alone would put Ramp 0 top.
    const payoffs = Array.from({ length: 6 }, (_, i) => ({ name: `Payoff ${i}`, strength: 90 - i }))
    const out = analyzeCut({
      ...tierBase, totalCards: 21,
      benchFor: role => (role === ROLE_SYNERGY ? payoffs : null),
    })
    const order = out.recommended.map(c => c.name)
    expect(order.indexOf('Syn 50')).toBeLessThan(order.indexOf('Ramp 0'))
    const syn50 = out.recommended.find(c => c.name === 'Syn 50')
    expect(syn50.reason).toBe('better available')
    // …and within the benched tier it's still weakest-first.
    expect(order[0]).toBe('Syn 0')
  })

  it('spends each replacement once instead of on the whole role', () => {
    // The bug the deck view showed: ONE unplayed Hardened Scales benched eight
    // cards at once, each claiming "better available: Hardened Scales". It can
    // replace one card, so exactly one card may be benched — and it must be the
    // weakest, not whichever happened to be compared first.
    const out = analyzeCut({
      ...tierBase, totalCards: 25,
      benchFor: role => (role === ROLE_SYNERGY ? [{ name: 'Hardened Scales', strength: 90 }] : null),
    })
    const benched = out.recommended.concat(out.extra).filter(c => c.tier === CUT_TIER.BENCHED)
    expect(benched).toHaveLength(1)
    expect(benched[0].name).toBe('Syn 0')
    expect(benched[0].benched.name).toBe('Hardened Scales')
  })

  it('pairs each deck card with its own replacement, strongest against weakest', () => {
    const out = analyzeCut({
      ...tierBase, totalCards: 25,
      benchFor: role => (role === ROLE_SYNERGY
        ? [{ name: 'Best', strength: 95 }, { name: 'Second', strength: 90 }]
        : null),
    })
    const benched = out.recommended.concat(out.extra).filter(c => c.tier === CUT_TIER.BENCHED)
    expect(benched).toHaveLength(2)
    expect(benched.map(c => [c.name, c.benched.name])).toEqual([
      ['Syn 0', 'Best'],
      ['Syn 10', 'Second'],
    ])
  })

  it('stops pairing at the first replacement that is not clearly better', () => {
    // Syn cards run 0,10,20,30,40,50. Two replacements at 95 and 30: the first
    // clears RANK_BUCKET against Syn 0, the second does not against Syn 10
    // (30 - 10 = 20 clears)… so use a bench that genuinely fails on the second.
    const out = analyzeCut({
      ...tierBase, totalCards: 25,
      benchFor: role => (role === ROLE_SYNERGY
        ? [{ name: 'Best', strength: 95 }, { name: 'Marginal', strength: 12 }]
        : null),
    })
    const benched = out.recommended.concat(out.extra).filter(c => c.tier === CUT_TIER.BENCHED)
    expect(benched.map(c => c.name)).toEqual(['Syn 0'])
  })

  it('caps EXCESS at the category overage so a category is never pushed under', () => {
    // Ramp holds 6 against a target of 4 → exactly 2 cards are "extra Ramp".
    // The third-weakest Ramp card is not excess, whatever the deck needs to lose.
    const out = analyzeCut({ ...tierBase, totalCards: 20 })
    const all = out.recommended.concat(out.extra)
    const excess = all.filter(c => c.tier === CUT_TIER.EXCESS && c.role === ROLE_RAMP)
    expect(excess).toHaveLength(2)
    // …and they are that category's two weakest.
    expect(excess.map(c => c.name).sort()).toEqual(['Ramp 0', 'Ramp 10'])
  })

  it('leaves a protected card out of its category EXCESS slots', () => {
    // Ramp 0 is the weakest Ramp card but is a mana source, so it can't be cut.
    // Its EXCESS slot must pass to the next-weakest rather than being wasted.
    const out = analyzeCut({
      ...tierBase, totalCards: 20,
      strengthOf: dc => (dc.name === 'Ramp 0' ? 0 : Number(dc.name.split(' ')[1]) || 0),
      deckCards: tierDeck.map(dc => (dc.id === 'ramp0'
        ? { ...dc, type_line: 'Artifact', oracle_text: '{T}: Add {G}.' } : dc)),
    })
    const all = out.recommended.concat(out.extra)
    const excess = all.filter(c => c.tier === CUT_TIER.EXCESS && c.role === ROLE_RAMP)
    expect(excess.map(c => c.name)).not.toContain('Ramp 0')
    expect(excess).toHaveLength(2)
  })

  it('treats a supplied shape cap as its own overfilled category', () => {
    // Ramp is 2 over AND three Ramp cards are "expensive" against an allowance
    // of 1, so 2 of them are over the cap. The cap is checked first, so those
    // two are labelled by the cap rather than as extra Ramp.
    const out = analyzeCut({
      ...tierBase, totalCards: 20,
      excessCategories: [{
        label: 'over the top-end cap',
        over: 2,
        includes: r => ['Ramp 0', 'Ramp 10', 'Ramp 20'].includes(r.name),
      }],
    })
    const all = out.recommended.concat(out.extra)
    const capped = all.filter(c => c.excessLabel === 'over the top-end cap')
    expect(capped).toHaveLength(2)
    // …and it takes the two weakest of the three, like any other category.
    expect(capped.map(c => c.name).sort()).toEqual(['Ramp 0', 'Ramp 10'])
    expect(capped[0].reason).toBe('over the top-end cap')
  })

  it('does not let one card fill two categories at once', () => {
    // Ramp 0 is over the cap AND the weakest of an over-target Ramp. It should
    // be claimed once, by the cap, leaving Ramp's own two slots to other cards.
    const out = analyzeCut({
      ...tierBase, totalCards: 20,
      excessCategories: [{ label: 'over the top-end cap', over: 1, includes: r => r.name === 'Ramp 0' }],
    })
    const all = out.recommended.concat(out.extra)
    const ramp0 = all.find(c => c.name === 'Ramp 0')
    expect(ramp0.excessLabel).toBe('over the top-end cap')
    const extraRamp = all.filter(c => c.excessLabel === `extra ${ROLE_RAMP}`)
    expect(extraRamp.map(c => c.name)).toEqual(['Ramp 10', 'Ramp 20'])
  })

  it('ignores a shape category that is not actually over', () => {
    const out = analyzeCut({
      ...tierBase, totalCards: 20,
      excessCategories: [{ label: 'over the top-end cap', over: 0, includes: () => true }],
    })
    const all = out.recommended.concat(out.extra)
    expect(all.every(c => c.excessLabel !== 'over the top-end cap')).toBe(true)
  })

  it('compares the bench on the same clamped scale as the score', () => {
    // scoreCandidate can return above 100 (inclusion plus the multi-role and
    // keyword bonuses). The bench test used to compare RAW strength while the
    // ranking compared a clamped one, so a 130-strength bench looked 30 better
    // than a maxed-out deck card that the ranking called its equal.
    const out = analyzeCut({
      ...tierBase, totalCards: 15,
      strengthOf: () => 100,
      benchFor: () => ([{ name: 'Overrated', strength: 130 }]),
    })
    expect(out.recommended.every(c => c.tier !== CUT_TIER.BENCHED)).toBe(true)
  })

  it('falls back to inclusion-only ranking when no strength is injected', () => {
    // The harness and the unit tests above run this path; it must stay the plain
    // pre-strength behaviour rather than silently scoring everything 0.
    const out = analyzeCut({ ...tierBase, totalCards: 15 })
    expect(out.recommended[0].name).toBe('Ramp 0')
  })
})

describe('rankCutCandidates', () => {
  const unpopular = { id: 'a', name: 'Unpopular', role: ROLE_SYNERGY, cmc: 2, inclusion: 10, hasData: true }
  const offMeta   = { id: 'b', name: 'Off-meta',  role: ROLE_SYNERGY, cmc: 2, inclusion: 0,  hasData: false }
  const overbuilt = { id: 'c', name: 'Overbuilt', role: ROLE_RAMP,    cmc: 2, inclusion: 90, hasData: true }

  it('cuts an off-meta unknown card before a tracked low-inclusion one', () => {
    // Off-meta = not on the commander's EDHREC page = ≈0% of tracked decks, so
    // it reads as most-cuttable — a tracked staple is protected above it.
    const ranked = rankCutCandidates([unpopular, offMeta])
    expect(ranked[0].name).toBe('Off-meta')
    expect(ranked[1].name).toBe('Unpopular')
  })

  it('cuts a genuinely unpopular card before an over-quota staple', () => {
    // The intended order: bad cards first, THEN the worst of an overfilled
    // category. A 90%-inclusion card three over its target is still a card the
    // crowd plays; a 10%-inclusion card is not, whatever its category.
    const ranked = rankCutCandidates([overbuilt, unpopular])
    expect(ranked[0].name).toBe('Unpopular')
  })

  it('sorts by tier before score, and names the tier as the reason', () => {
    // The requested order, stated as strongly as possible: the BENCHED card is
    // the most-played of the three (90%) and the TRIM card the least (off-meta),
    // so score alone would invert this completely. Tier wins.
    const benched = { ...overbuilt, id: 'x', name: 'Benched', tier: CUT_TIER.BENCHED }
    const excess = { ...unpopular, id: 'y', name: 'Excess', role: ROLE_RAMP, tier: CUT_TIER.EXCESS }
    const trim = { ...offMeta, id: 'z', name: 'Trim', tier: CUT_TIER.TRIM }
    const ranked = rankCutCandidates([trim, excess, benched])
    expect(ranked.map(c => c.name)).toEqual(['Benched', 'Excess', 'Trim'])
    expect(ranked[0].reason).toBe('better available')
    expect(ranked[1].reason).toBe(`extra ${ROLE_RAMP}`)
  })

  it('ranks by card quality within a tier, ignoring role overage', () => {
    // Overage decides the TIER, never the order inside one — otherwise a card
    // could be promoted twice for the same reason.
    const weak = { ...unpopular, id: 'p', name: 'Weak', tier: CUT_TIER.TRIM }
    const strongButOver = { ...overbuilt, id: 'q', name: 'StrongButOver', tier: CUT_TIER.TRIM }
    const ranked = rankCutCandidates([strongButOver, weak])
    expect(ranked.map(c => c.name)).toEqual(['Weak', 'StrongButOver'])
  })

  it('sorts protected cards last however weak they are', () => {
    const junkButProtected = { ...offMeta, id: 'm', name: 'Signet', isManaSource: true }
    const ranked = rankCutCandidates([junkButProtected, unpopular])
    expect(ranked[ranked.length - 1].name).toBe('Signet')
    expect(ranked[ranked.length - 1].protectedAs).toBe('mana source')
  })

  it('prefers strength over raw inclusion when both are supplied', () => {
    // A recommander pick: nobody on EDHREC runs it, but the fill chose it and
    // scored it 45. Before strength existed it read as inclusion 0 — maximum
    // cuttability — so the assistant recommended cutting its own picks first.
    const recPick = { ...offMeta, id: 'r', name: 'Rec pick', strength: 45 }
    const ranked = rankCutCandidates([recPick, unpopular])
    expect(ranked[0].name).toBe('Unpopular')
    expect(ranked[1].name).toBe('Rec pick')
  })

  it('takes no mode argument — a second argument changes nothing', () => {
    // Guards the merge: callers that still pass the old mode string must not
    // silently get a different ranking than callers that don't.
    const plain = rankCutCandidates([unpopular, offMeta, overbuilt])
    const stale = rankCutCandidates([unpopular, offMeta, overbuilt], 'redundancy')
    expect(stale.map(c => c.name)).toEqual(plain.map(c => c.name))
  })

  it('attaches a reason and preserves length', () => {
    const ranked = rankCutCandidates([unpopular, offMeta, overbuilt])
    expect(ranked).toHaveLength(3)
    expect(ranked.every(c => typeof c.reason === 'string' && c.reason)).toBe(true)
  })
})

// ── enrichPlanWithEdhrec ──────────────────────────────────────────────────────
describe('enrichPlanWithEdhrec', () => {
  const baseCards = () => {
    const cards = [
      makeCard('Cultivate', { oracle: 'Search your library for up to two basic land cards.', type: 'Sorcery', cmc: 3 }),
      makeCard('Rampant Growth', { oracle: 'Search your library for a basic land card.', type: 'Sorcery', cmc: 2 }),
    ]
    return assemble(cards)
  }

  it('returns the plan unchanged when EDHREC is null', async () => {
    const { ownedCards, sfMap } = baseCards()
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })
    const out = await enrichPlanWithEdhrec(plan, async () => null)
    expect(out).toBe(plan)
    expect(role(out, ROLE_RAMP).edhrecUpgrades).toEqual([])
  })

  it('keeps ratings for deck cards below the recommendation cutoff, even without a binder copy', async () => {
    const plan = analyzeBuildPlan({
      commander: { name: 'Cmd', color_identity: [] }, ownedCards: [],
      currentDeckCards: [{ name: 'Low inclusion' }],
    })
    const cards = Array.from({ length: 155 }, (_, i) => ({ name: `Popular ${i}`, inclusion: 75 }))
    cards.push({ name: 'Low inclusion', inclusion: 5, potentialDecks: 250 })
    const out = await enrichPlanWithEdhrec(plan, async () => ({ categories: [{ header: 'Ramp', cards }] }))
    expect(out.roles.flatMap(r => r.edhrecUpgrades).some(c => c.name === 'Low inclusion')).toBe(false)
    expect(out.edhrecInclusionByName.get('low inclusion')).toBe(2)
  })

  it('boosts and re-ranks owned candidates by inclusion', async () => {
    const { ownedCards, sfMap } = baseCards()
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })
    // Default rank is by CMC: Rampant Growth (2) before Cultivate (3).
    expect(role(plan, ROLE_RAMP).ownedCandidates[0].name).toBe('Rampant Growth')

    const edhrec = {
      categories: [{
        header: 'Ramp',
        cards: [
          { name: 'Cultivate', inclusion: 90, cmc: 3, type: 'Sorcery' },
          { name: 'Rampant Growth', inclusion: 20, cmc: 2, type: 'Sorcery' },
        ],
      }],
    }
    const out = await enrichPlanWithEdhrec(plan, async () => edhrec)
    // After enrichment, Cultivate (90%) ranks above Rampant Growth (20%).
    expect(role(out, ROLE_RAMP).ownedCandidates[0].name).toBe('Cultivate')
    expect(role(out, ROLE_RAMP).ownedCandidates[0].edhrecInclusion).toBe(90)
    // The input plan is left untouched (enrichment returns a clone).
    expect(role(plan, ROLE_RAMP).ownedCandidates[0].name).toBe('Rampant Growth')
  })

  it('fills upgrades with high-inclusion cards the user does not own', async () => {
    const { ownedCards, sfMap } = baseCards()
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })
    const edhrec = {
      categories: [{
        header: 'Ramp',
        cards: [
          { name: 'Cultivate', inclusion: 90, cmc: 3, type: 'Sorcery' }, // owned
          { name: 'Sol Ring', inclusion: 95, cmc: 1, type: 'Artifact' }, // not owned
        ],
      }],
    }
    const out = await enrichPlanWithEdhrec(plan, async () => edhrec)
    const upgrades = role(out, ROLE_RAMP).edhrecUpgrades.map(u => u.name)
    expect(upgrades).toContain('Sol Ring')
    expect(upgrades).not.toContain('Cultivate')
  })

  it('classifies unowned upgrades by oracle text when card meta is provided', async () => {
    // EDHREC lists Opt under a type-based "Instants" header (no functional role),
    // so without rules text it would fall into Synergy. With fetched oracle text
    // it lands in Draw, and the resolved art is attached.
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] } })
    const edhrec = { categories: [{ header: 'Instants', cards: [
      { name: 'Opt', inclusion: 80, potentialDecks: 100, cmc: 1, type: 'Instant' },
    ] }] }
    const fetchMeta = async names =>
      names.map(n => ({ name: n, type_line: 'Instant', oracle_text: 'Draw a card.', image: 'opt.jpg' }))
    const out = await enrichPlanWithEdhrec(plan, async () => edhrec, fetchMeta)
    const draw = role(out, ROLE_DRAW).edhrecUpgrades.find(u => u.name === 'Opt')
    expect(draw).toBeTruthy()
    expect(draw.image).toBe('opt.jpg')
    expect(role(out, ROLE_SYNERGY).edhrecUpgrades.map(u => u.name)).not.toContain('Opt')
  })

  it('retains a deep candidate pool for auto-fill (well past the display cap)', async () => {
    // Empty collection → Ramp gap == its full ideal (11). The retained pool is
    // kept much deeper than the on-screen display cap so budget/bracket filters
    // downstream still leave auto-fill enough candidates to reach 100. With 40
    // rocks available and a deep pool, all 40 are retained.
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] } })
    const cards = Array.from({ length: 40 }, (_, i) => ({
      name: `Rock ${i}`, inclusion: 100 - i, cmc: 2, type: 'Artifact',
    }))
    const edhrec = { categories: [{ header: 'Mana Artifacts', cards }] }
    const out = await enrichPlanWithEdhrec(plan, async () => edhrec)
    const ramp = role(out, ROLE_RAMP)
    expect(ramp.edhrecUpgrades.length).toBeGreaterThan(24) // deeper than display
    expect(ramp.edhrecUpgrades).toHaveLength(40)           // all available retained
    // Sorted by inclusion desc, so the top pick is the highest-inclusion rock.
    expect(ramp.edhrecUpgrades[0].name).toBe('Rock 0')
  })

  it('keeps every available card when the gap is 0', async () => {
    // Board Wipe ideal is 3. Own 3 wipes that are all already in the deck →
    // current 3, gap 0; the deep pool still admits every available sweeper.
    const owned = [
      makeCard('Wrath of God', { oracle: 'Destroy all creatures.', type: 'Sorcery' }),
      makeCard('Damnation', { oracle: 'Destroy all creatures.', type: 'Sorcery' }),
      makeCard('Day of Judgment', { oracle: 'Destroy all creatures.', type: 'Sorcery' }),
    ]
    const { ownedCards, sfMap } = assemble(owned)
    const plan = analyzeBuildPlan({
      commander: { name: 'Cmd', color_identity: [] },
      ownedCards,
      sfMap,
      currentDeckCards: owned.map(c => ({ name: c.row.name })),
    })
    const cards = Array.from({ length: 20 }, (_, i) => ({
      name: `Sweeper ${i}`, inclusion: 100 - i, cmc: 4, type: 'Sorcery',
    }))
    const edhrec = { categories: [{ header: 'Board Wipes', cards }] }
    const out = await enrichPlanWithEdhrec(plan, async () => edhrec)
    const wipe = role(out, ROLE_WIPE)
    expect(wipe.gap).toBe(0)
    expect(wipe.edhrecUpgrades).toHaveLength(20) // all 20 available, well under the pool depth
  })

  it('re-buckets an owned card into EDHREC\'s functional role', async () => {
    // A mana rock with no oracle text classifies locally as Synergy (the
    // type-only fallback), but EDHREC lists it under "Mana Artifacts" → Ramp.
    const { ownedCards, sfMap } = assemble([
      makeCard('Mystery Rock', { oracle: '', type: 'Artifact', cmc: 2 }),
    ])
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })
    expect(role(plan, ROLE_SYNERGY).ownedCandidates.map(c => c.name)).toContain('Mystery Rock')

    const edhrec = { categories: [{ header: 'Mana Artifacts', cards: [{ name: 'Mystery Rock', inclusion: 80, cmc: 2, type: 'Artifact' }] }] }
    const out = await enrichPlanWithEdhrec(plan, async () => edhrec)
    expect(role(out, ROLE_RAMP).ownedCandidates.map(c => c.name)).toContain('Mystery Rock')
    expect(role(out, ROLE_SYNERGY).ownedCandidates.map(c => c.name)).not.toContain('Mystery Rock')
  })

  it('keeps the local role when EDHREC\'s header is type-based', async () => {
    // "Creatures" maps to no functional role (edhrecHeaderToRole → null), so an
    // owned card there must stay where local classification put it.
    const { ownedCards, sfMap } = assemble([
      makeCard('Some Beast', { oracle: '', type: 'Creature', cmc: 4 }),
    ])
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })
    const localRole = plan.roles.find(r => r.ownedCandidates.some(c => c.name === 'Some Beast')).role
    const edhrec = { categories: [{ header: 'Creatures', cards: [{ name: 'Some Beast', inclusion: 50, cmc: 4, type: 'Creature' }] }] }
    const out = await enrichPlanWithEdhrec(plan, async () => edhrec)
    expect(role(out, localRole).ownedCandidates.map(c => c.name)).toContain('Some Beast')
  })

  it('returns the plan unchanged when the fetcher throws', async () => {
    const { ownedCards, sfMap } = baseCards()
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })
    const out = await enrichPlanWithEdhrec(plan, async () => { throw new Error('network down') })
    expect(out).toBe(plan)
    expect(role(out, ROLE_RAMP).edhrecUpgrades).toEqual([])
  })

  it('recognizes an owned DFC listed by EDHREC under its front-face name', async () => {
    // Regression: EDHREC names DFCs by front face only, owned rows carry the
    // full "Front // Back" name. The card must be enriched as owned — not
    // duplicated into the not-owned upgrade list.
    const { ownedCards, sfMap } = assemble([
      makeCard("Azusa's Many Journeys // Likeness of the Seeker", {
        oracle: 'You may play an additional land each turn.', type: 'Enchantment — Saga', cmc: 2,
      }),
    ])
    const plan = analyzeBuildPlan({ commander: { name: 'Cmd', color_identity: [] }, ownedCards, sfMap })
    const edhrec = { categories: [{ header: 'Ramp', cards: [
      { name: "Azusa's Many Journeys", inclusion: 50, cmc: 2, type: 'Enchantment' },
    ] }] }
    const out = await enrichPlanWithEdhrec(plan, async () => edhrec)
    const ramp = role(out, ROLE_RAMP)
    expect(ramp.edhrecUpgrades.map(u => u.name)).not.toContain("Azusa's Many Journeys")
    const owned = out.roles.flatMap(r => r.ownedCandidates)
      .find(c => c.name === "Azusa's Many Journeys // Likeness of the Seeker")
    expect(owned.edhrecInclusion).toBe(50)
  })
})

// ── roleOfDeckCard / countByRole (deck classification) ────────────────────────
// Regression coverage for the "everything collapses into Synergy" bug: deck
// cards must classify by their oracle text when that's confident, and only fall
// back to the plan's role when oracle text yields nothing functional.
describe('roleOfDeckCard', () => {
  const sfMap = {
    s1: { oracle_text: 'Counter target spell.', type_line: 'Instant' },     // Removal
    s2: { oracle_text: '', type_line: 'Artifact' },                          // no oracle → Synergy by text
    s3: { oracle_text: '{T}: Add {C}{C}.', type_line: 'Artifact' },          // Ramp
  }

  it('uses the confident oracle-text role and ignores the plan role', () => {
    // The plan (stale) says Synergy, but the oracle clearly makes it Removal.
    const roleByName = new Map([['counterspell', ROLE_SYNERGY]])
    expect(roleOfDeckCard({ scryfall_id: 's1', name: 'Counterspell' }, sfMap, roleByName))
      .toBe(ROLE_REMOVAL)
  })

  it('falls back to the plan role only when oracle text is non-functional', () => {
    // s2 has no usable oracle (→ Synergy by text), so EDHREC re-bucketing wins.
    const roleByName = new Map([['mystery rock', ROLE_RAMP]])
    expect(roleOfDeckCard({ scryfall_id: 's2', name: 'Mystery Rock' }, sfMap, roleByName))
      .toBe(ROLE_RAMP)
  })

  it('lands in Synergy when neither oracle nor plan classify it', () => {
    expect(roleOfDeckCard({ scryfall_id: 's2', name: 'Unknown' }, sfMap, new Map()))
      .toBe(ROLE_SYNERGY)
  })

  it('is missing-sfMap tolerant (no entry → relies on the plan / Synergy)', () => {
    expect(roleOfDeckCard({ scryfall_id: 'absent', name: 'X' }, sfMap, new Map())).toBe(ROLE_SYNERGY)
  })

  it('resolves a DFC deck row against a plan role keyed by front-face name', () => {
    // EDHREC upgrade entries name DFCs by front face; the deck row added from
    // one carries the full "Front // Back" name and must still find its role.
    const roleByName = new Map([['mystery rock', ROLE_RAMP]])
    expect(roleOfDeckCard({ scryfall_id: 's2', name: 'Mystery Rock // Hidden Gem' }, sfMap, roleByName))
      .toBe(ROLE_RAMP)
  })
})

describe('countByRole', () => {
  const sfMap = {
    s1: { oracle_text: 'Counter target spell.', type_line: 'Instant' },
    s3: { oracle_text: '{T}: Add {C}{C}.', type_line: 'Artifact' },
    sL: { oracle_text: '', type_line: 'Basic Land — Forest' },
  }
  it('buckets each deck card and excludes the commander, summing qty', () => {
    const deckCards = [
      { scryfall_id: 'cmd', name: 'Cmd', is_commander: true, qty: 1 },
      { scryfall_id: 's1', name: 'Counterspell', qty: 1 },
      { scryfall_id: 's3', name: 'Sol Ring', qty: 1 },
      { scryfall_id: 'sL', name: 'Forest', qty: 8 },
    ]
    const counts = countByRole(deckCards, sfMap, new Map())
    expect(counts.get(ROLE_REMOVAL)).toBe(1)
    expect(counts.get(ROLE_RAMP)).toBe(1)
    expect(counts.get(ROLE_LANDS)).toBe(8)   // qty summed
    expect(counts.get(ROLE_WIPE)).toBe(0)
  })
})

// ── pickCheapestEnglish ───────────────────────────────────────────────────────
describe('pickCheapestEnglish', () => {
  it('skips a cheaper foreign printing and picks the cheapest English one', () => {
    // Sorted cheapest-first: a foreign printing is cheapest, but must be skipped.
    const candidates = [
      { id: 'zhs', price: 0.50 },
      { id: 'en1', price: 0.72 },
      { id: 'en2', price: 1.20 },
    ]
    const langById = new Map([['zhs', 'zhs'], ['en1', 'en'], ['en2', 'en']])
    expect(pickCheapestEnglish(candidates, langById).id).toBe('en1')
  })

  it('returns null when no candidate is English', () => {
    const candidates = [{ id: 'ja', price: 1 }, { id: 'de', price: 2 }]
    const langById = new Map([['ja', 'ja'], ['de', 'de']])
    expect(pickCheapestEnglish(candidates, langById)).toBeNull()
  })

  it('tolerates empty input', () => {
    expect(pickCheapestEnglish([], new Map())).toBeNull()
    expect(pickCheapestEnglish(null, new Map())).toBeNull()
  })
})

// ── Post-fill combo completion ────────────────────────────────────────────────
// Raw Commander Spellbook `almostIncluded` row shape.
const rawCombo = (id, useNames, produce = 'infinite mana') => ({
  id,
  uses: useNames.map(name => ({ card: { name } })),
  produces: [{ feature: { name: produce } }],
})

describe('mapAlmostCombos', () => {
  it('keeps 1–2-missing combos, flags owned pieces, sorts owned-first', () => {
    const almost = [
      rawCombo('a', ['Have A', 'Have B', 'Need Unowned']),   // 1 missing, unowned
      rawCombo('b', ['Have A', 'Need Owned']),                // 1 missing, owned
      rawCombo('c', ['Need X', 'Need Y', 'Need Z']),          // 3 missing → dropped
    ]
    const deckNameKeys = new Set(['have a', 'have b'])
    const ownedNameKeys = new Set(['need owned'])
    const out = mapAlmostCombos({ almost, deckNameKeys, ownedNameKeys })
    expect(out.map(c => c.id)).toEqual(['b', 'a']) // owned-missing combo first
    expect(out[0].missing).toEqual([{ name: 'Need Owned', owned: true }])
    expect(out[1].missing).toEqual([{ name: 'Need Unowned', owned: false }])
  })

  it('honors the limit', () => {
    const almost = [rawCombo('a', ['H', 'N1']), rawCombo('b', ['H', 'N2'])]
    const out = mapAlmostCombos({ almost, deckNameKeys: new Set(['h']), ownedNameKeys: new Set(), limit: 1 })
    expect(out).toHaveLength(1)
  })

  it('tolerates empty / missing input', () => {
    expect(mapAlmostCombos({})).toEqual([])
    expect(mapAlmostCombos({ almost: null })).toEqual([])
  })

  // The summary pipeline as BuildAssistant composes it: identity filter BEFORE
  // mapping (mapAlmostCombos drops `identity`), bracket filter BEFORE the
  // display cap. An off-identity combo must never surface (its pieces are
  // illegal one-click adds), and a bracket-fitting combo must not be pushed
  // out by bracket-unfitting ones that a pre-filter cap would have kept.
  it('summary pipeline: drops off-identity combos and caps after the bracket filter', () => {
    const offColor = { ...rawCombo('off', ['Have A', 'Need Blue', 'Need More']), identity: 'wu' }
    const fast2 = { ...rawCombo('fast', ['Have A', 'Need R1']), identity: 'r' }
    const fits = { ...rawCombo('ok', ['Have A', 'Have B', 'Need R2']), identity: 'r' }
    const deckNameKeys = new Set(['have a', 'have b'])

    const inIdentity = [offColor, fast2, fits].filter(c => comboInColorIdentity(c, ['R']))
    expect(inIdentity.map(c => c.id)).toEqual(['fast', 'ok'])

    const mapped = mapAlmostCombos({ almost: inIdentity, deckNameKeys, ownedNameKeys: new Set() })
    const suggested = mapped.filter(c => comboFitsBracket(c.uses.length, 3)).slice(0, 12)
    expect(suggested.map(c => c.id)).toEqual(['ok']) // fast 2-card hidden at B3
  })
})

describe('spendableSlotsAfterLands', () => {
  it('reserves the lands shortfall out of the open slots', () => {
    // 6 open slots, 30/33 lands → 3 slots belong to basics, 3 free for GCs.
    expect(spendableSlotsAfterLands({ openSlots: 6, currentLands: 30, landTarget: 33 })).toBe(3)
  })
  it('gives every open slot when the manabase is at/above target', () => {
    expect(spendableSlotsAfterLands({ openSlots: 4, currentLands: 33, landTarget: 33 })).toBe(4)
    expect(spendableSlotsAfterLands({ openSlots: 4, currentLands: 35, landTarget: 33 })).toBe(4)
  })
  it('gives nothing when basics need every open slot (or more)', () => {
    expect(spendableSlotsAfterLands({ openSlots: 4, currentLands: 25, landTarget: 33 })).toBe(0)
    expect(spendableSlotsAfterLands({ openSlots: 0, currentLands: 30, landTarget: 33 })).toBe(0)
  })
})

describe('comboTargetForBracket / effectiveComboBracket', () => {
  it('scales the combo target by bracket', () => {
    expect(comboTargetForBracket(null)).toBe(1) // no bracket → aim low
    expect(comboTargetForBracket(1)).toBe(0)
    expect(comboTargetForBracket(2)).toBe(0)
    expect(comboTargetForBracket(3)).toBe(2)
    expect(comboTargetForBracket(4)).toBe(3)
    expect(comboTargetForBracket(5)).toBe(3)
  })
  it('maps a null bracket to 3 for combo-fit filtering (no fast 2-card)', () => {
    expect(effectiveComboBracket(null)).toBe(3)
    expect(effectiveComboBracket(4)).toBe(4)
  })
})

describe('planComboCompletion', () => {
  // Normalized combos (as mapAlmostCombos would return). 3-card so they pass the
  // bracket-3 fit filter (comboFitsBracket needs ≥ 3 pieces at bracket 3).
  const owned1 = { id: 'o1', uses: ['A', 'B', 'X'], missing: [{ name: 'B', owned: true }] }
  const owned2 = { id: 'o2', uses: ['C', 'D', 'Y'], missing: [{ name: 'D', owned: true }] }
  const owned3 = { id: 'o3', uses: ['E', 'F', 'Z'], missing: [{ name: 'F', owned: true }] }
  const unowned = { id: 'u1', uses: ['G', 'H', 'W'], missing: [{ name: 'H', owned: false }] }

  it('adds nothing at bracket ≤ 2', () => {
    const r = planComboCompletion({ almostCombos: [owned1], targetBracket: 2, source: 'owned' })
    expect(r.pieces).toEqual([])
    expect(r.combosCompleted).toBe(0)
  })

  it("owned source: only completes combos whose missing pieces are owned", () => {
    const r = planComboCompletion({ almostCombos: [unowned, owned1], targetBracket: 3, source: 'owned' })
    expect(r.combosCompleted).toBe(1)
    expect(r.pieces).toEqual([{ name: 'B', owned: true }])
  })

  it('recommended source: reaches for unowned pieces too', () => {
    const r = planComboCompletion({ almostCombos: [unowned], targetBracket: 3, source: 'recommended' })
    expect(r.combosCompleted).toBe(1)
    expect(r.pieces).toEqual([{ name: 'H', owned: false }])
  })

  it('respects the bracket-scaled target (bracket 3 → 2 combos)', () => {
    const r = planComboCompletion({ almostCombos: [owned1, owned2, owned3], targetBracket: 3, source: 'owned' })
    expect(r.combosCompleted).toBe(2)
    expect(r.pieces.map(p => p.name)).toEqual(['B', 'D'])
  })

  it('bracket 4 allows fast 2-card combos and a higher target', () => {
    const fast = [0, 1].map(i => ({ id: `t${i}`, uses: ['P1', `Q${i}`], missing: [{ name: `Q${i}`, owned: true }] }))
    const r = planComboCompletion({ almostCombos: fast, targetBracket: 4, source: 'owned' })
    expect(r.combosCompleted).toBe(2)
  })

  it('null bracket excludes fast 2-card combos and aims for 1', () => {
    const fast = { id: 'f', uses: ['P1', 'P2'], missing: [{ name: 'P2', owned: true }] } // 2-card
    const threeCard = { id: 'tc', uses: ['A', 'B', 'C'], missing: [{ name: 'C', owned: true }] }
    const r = planComboCompletion({ almostCombos: [fast, threeCard], targetBracket: null, source: 'owned' })
    expect(r.combosCompleted).toBe(1)
    expect(r.pieces).toEqual([{ name: 'C', owned: true }]) // fast 2-card skipped
  })

  it('filters pieces by budget', () => {
    const r = planComboCompletion({
      almostCombos: [owned1], targetBracket: 3, source: 'owned',
      passesBudget: name => name !== 'B',
    })
    expect(r.pieces).toEqual([])
    expect(r.combosCompleted).toBe(0)
  })

  it('caps total pieces to maxPieces (deck room), skipping combos that overflow', () => {
    // Two 1-missing combos want 2 pieces total; room for only 1 → one combo.
    const r = planComboCompletion({
      almostCombos: [owned1, owned2], targetBracket: 3, source: 'owned', maxPieces: 1,
    })
    expect(r.combosCompleted).toBe(1)
    expect(r.pieces).toEqual([{ name: 'B', owned: true }])
  })

  it('maxPieces: skips an oversized combo but still fits a smaller later one', () => {
    const twoMissing = { id: 'm2', uses: ['A', 'B', 'C'], missing: [{ name: 'B', owned: true }, { name: 'C', owned: true }] }
    const r = planComboCompletion({
      almostCombos: [twoMissing, owned2], targetBracket: 3, source: 'owned', maxPieces: 1,
    })
    // twoMissing needs 2 (skipped); owned2 needs 1 (fits).
    expect(r.pieces).toEqual([{ name: 'D', owned: true }])
    expect(r.combosCompleted).toBe(1)
  })

  it('maxPieces 0 adds nothing', () => {
    const r = planComboCompletion({ almostCombos: [owned1], targetBracket: 3, source: 'owned', maxPieces: 0 })
    expect(r.pieces).toEqual([])
    expect(r.combosCompleted).toBe(0)
  })

  it('de-dupes pieces across combos and against already-added / in-deck names', () => {
    const shareB = { id: 's', uses: ['A', 'B'], missing: [{ name: 'B', owned: true }] }
    const r = planComboCompletion({
      almostCombos: [owned1, shareB, owned2], targetBracket: 4, source: 'owned',
      addedNames: new Set(), deckNameKeys: new Set(),
    })
    // owned1 adds B; shareB completes with no new piece (B already taken); owned2 adds D.
    expect(r.combosCompleted).toBe(3)
    expect(r.pieces.map(p => p.name)).toEqual(['B', 'D'])
  })

  it('reports protectedNames covering every piece of the completed combos', () => {
    const r = planComboCompletion({ almostCombos: [owned1], targetBracket: 3, source: 'owned' })
    expect(r.protectedNames).toEqual(new Set(['a', 'b', 'x']))
  })

  it('skips pieces already in the deck', () => {
    const r = planComboCompletion({
      almostCombos: [owned1], targetBracket: 3, source: 'owned',
      deckNameKeys: new Set(['b']),
    })
    expect(r.pieces).toEqual([])       // B already present
    expect(r.combosCompleted).toBe(1)  // still counts as completed
  })
})


// The last big set of invented numbers. Measured, COMMANDER_TEMPLATE is badly
// wrong for any archetype deck — Talrand runs ~41 instants and no arrangement of
// "Ramp 11 / Draw 12 / Removal 10" produces that.
describe('deriveRoleTemplate', () => {
  const card = (inclusionPct, oracle, type) => ({ inclusionPct, oracle, type })
  // 20 cards at full inclusion clears the thinness guard.
  const many = (n, oracle, type) => Array.from({ length: n }, () => card(1, oracle, type))

  it('returns nothing when the page is too thin to infer a shape', () => {
    expect(deriveRoleTemplate([card(0.5, '{T}: Add {C}.', 'Artifact')], 62)).toEqual({})
    expect(deriveRoleTemplate([], 62)).toEqual({})
  })

  it('sums to exactly the nonland budget', () => {
    const t = deriveRoleTemplate([
      ...many(10, '{T}: Add {C}{C}.', 'Artifact'),
      ...many(10, 'Draw two cards.', 'Sorcery'),
      ...many(10, 'Destroy target creature.', 'Instant'),
    ], 62)
    const sum = Object.values(t).filter(v => v !== 'remainder').reduce((a, v) => a + v.ideal, 0)
    expect(sum).toBe(62)
  })

  it('reflects the archetype rather than one fixed shape', () => {
    // A spellslinger page: mostly cheap interaction and draw, almost no ramp.
    const spells = deriveRoleTemplate([
      ...many(30, 'Draw two cards.', 'Instant'),
      ...many(20, 'Counter target spell.', 'Instant'),
      ...many(2, '{T}: Add {C}{C}.', 'Artifact'),
    ], 62)
    expect(spells[ROLE_DRAW].ideal).toBeGreaterThan(spells[ROLE_RAMP].ideal * 3)
  })

  it('excludes lands — the manabase is Karsten\'s job, not the crowd\'s', () => {
    const t = deriveRoleTemplate([
      ...many(20, '{T}: Add {G}.', 'Land'),
      ...many(20, 'Draw two cards.', 'Sorcery'),
    ], 62)
    expect(t[ROLE_LANDS]).toBeUndefined()
  })

  // The subtlest failure mode: coarseRole puts loot spells in Draw, our Draw
  // quota does not. Deriving with the crowd's definition and measuring with ours
  // would leave Draw permanently short and make auto-fill overfill it forever.
  it('derives Draw with the same definition the live count uses', () => {
    const loot = deriveRoleTemplate(many(30, 'Draw two cards, then discard two cards.', 'Sorcery'), 62)
    const real = deriveRoleTemplate(many(30, 'Draw two cards.', 'Sorcery'), 62)
    expect(real[ROLE_DRAW].ideal).toBeGreaterThan(40)
    // Looting must NOT inflate the Draw target.
    expect(loot[ROLE_DRAW]?.ideal ?? 0).toBe(0)
  })

  it('keeps Synergy as the remainder so downstream math is unchanged', () => {
    const t = deriveRoleTemplate([
      ...many(10, 'Whenever this attacks, create a 1/1 token.', 'Creature'),
      ...many(10, 'Draw two cards.', 'Sorcery'),
    ], 62)
    expect(t[ROLE_SYNERGY]).toBe('remainder')
  })

  it('sets min below ideal', () => {
    const t = deriveRoleTemplate(many(30, 'Draw two cards.', 'Sorcery'), 62)
    expect(t[ROLE_DRAW].min).toBeLessThan(t[ROLE_DRAW].ideal)
  })
})

// The scale was doing two jobs: making recommander picks visible, and ranking
// them honestly. It cannot do both — at 60 a routine 0.5 score outranked real
// staples and turned up sixth under a "best overall" heading. noveltyFloor now
// handles visibility, so this is free to be an honest strength estimate.
describe('RECOMMANDER_RANK_SCALE', () => {
  it('keeps a routine recommander pick below a modestly-played staple', () => {
    const rec = { name: 'Lead Pipe', score: 0.5, edhrecInclusion: 0 }
    const staple = { name: 'Real Staple', score: 0, edhrecInclusion: 25 }
    expect(recRank(rec)).toBeLessThan(recRank(staple))
  })

  it('still lets an exceptional recommander pick beat the long tail', () => {
    const strong = { name: 'Strong Pick', score: 0.9, edhrecInclusion: 0 }
    const fringe = { name: 'Fringe', score: 0, edhrecInclusion: 8 }
    expect(recRank(strong)).toBeGreaterThan(recRank(fringe))
  })
})

// The advisory cut list used to recommend exactly what the automated passes
// refuse to touch. On a real Ur-Dragon deck it suggested cutting two mana rocks
// in Balanced mode and a haste enabler in Least-played — while runEnginePass
// excludes mana rows outright (goldfish: protecting them is worth 2.9 points of
// commander-by-T5) and runComboPass locks combo pieces.
describe('cut protections', () => {
  const row = (id, name, extra = {}) => ({
    id, name, qty: 1, role: ROLE_RAMP, cmc: 3, inclusion: 10, hasData: true, ...extra,
  })

  it('names why a card is protected', () => {
    expect(cutProtection(row('a', 'Signet', { isManaSource: true }))).toBe('mana source')
    expect(cutProtection(row('b', 'Altar', { neededEnabler: 'sacOutlet' }))).toContain('sacOutlet')
    expect(cutProtection(row('c', 'Piece', { isComboPiece: true }))).toBe('combo piece')
    expect(cutProtection(row('d', 'Filler'))).toBeNull()
  })

  // A TIER, not a weight: no invented constant, and a deck genuinely far over
  // can still reach them once the unprotected cards are gone.
  it('sorts protected cards last however cuttable they score', () => {
    const ranked = rankCutCandidates([
      // Deliberately the most cuttable card on every axis except protection.
      row('rock', 'Mana Rock', { isManaSource: true, inclusion: 0, hasData: false, cmc: 9 }),
      row('keep', 'Popular Card', { inclusion: 95, cmc: 1 }),
    ], 'balanced')
    expect(ranked.map(r => r.name)).toEqual(['Popular Card', 'Mana Rock'])
    expect(ranked[1].protectedAs).toBe('mana source')
  })

  it('still cuts protected cards when nothing else is left', () => {
    const ranked = rankCutCandidates([
      row('a', 'Rock A', { isManaSource: true, inclusion: 5 }),
      row('b', 'Rock B', { isManaSource: true, inclusion: 80 }),
    ], 'balanced')
    // Both protected, so the normal ranking decides between them.
    expect(ranked.map(r => r.name)).toEqual(['Rock A', 'Rock B'])
  })

  it('protects nothing when the caller supplies no protection inputs', () => {
    const deckCards = [
      { id: '1', name: 'Sol Ring', qty: 1, scryfall_id: 's1' },
      { id: '2', name: 'Filler', qty: 1, scryfall_id: 's2' },
    ]
    const sfMap = {
      s1: { type_line: 'Artifact', oracle_text: '{T}: Add {C}{C}.', cmc: 1 },
      s2: { type_line: 'Enchantment', oracle_text: 'Draw a card.', cmc: 6 },
    }
    const plan = { deckSize: 100, roles: [{ role: ROLE_RAMP, target: 0 }, { role: ROLE_LANDS, target: 37 }] }
    const res = analyzeCut({
      plan, deckCards, sfMap, totalCards: 101,
      roleOf: () => ROLE_RAMP, inclusionOf: () => 0,
    })
    // No engineNeeds and no comboNames -> the mana source is flagged, but a
    // caller passing neither still gets the old ordering for enablers/combos.
    expect(res.recommended.length).toBe(1)
    expect(res.recommended[0].isComboPiece).toBe(false)
    expect(res.recommended[0].neededEnabler).toBeNull()
  })
})

describe('deck-wide bracket allowance', () => {
  const gcs = new Set(['rhystic study', 'sol ring', 'mana vault', 'cyclonic rift', 'mox diamond'])
  const facts = (name, oracle) => bracketFactsFor(name, oracle ? { oracle_text: oracle } : null, gcs)
  const totals = (patch = {}) => ({ ...EMPTY_BRACKET_TOTALS, ...patch })

  it('reads Game Changer, fast mana, land denial and extra-turn facts', () => {
    expect(facts('Rhystic Study')).toMatchObject({ gc: true, pfm: false })
    expect(facts('Mana Vault')).toMatchObject({ gc: true, pfm: true })
    expect(facts('Armageddon', 'Destroy all lands.')).toMatchObject({ gc: false, mld: true })
    expect(facts('Time Warp', 'Target player takes an extra turn after this one.')).toMatchObject({ extraTurn: true, multiTurn: false })
    expect(facts('Forest')).toEqual({ gc: false, pfm: false, mld: false, extraTurn: false, multiTurn: false })
  })

  it('builds totals from an analyzeBracket result', () => {
    expect(bracketTotalsFromAnalysis(null)).toEqual(EMPTY_BRACKET_TOTALS)
    expect(bracketTotalsFromAnalysis({ gameChangers: ['a', 'b'], permanentFastMana: ['b'], extraTurns: ['c'] }))
      .toEqual({ gc: 2, pfm: 1, mld: 0, extraTurns: 1, multiTurn: 0 })
  })

  it('lets Clash take a third Game Changer but not a fourth', () => {
    expect(breachesBracketTarget(3, totals({ gc: 2 }), facts('Rhystic Study'))).toBe(false)
    expect(breachesBracketTarget(3, totals({ gc: 3 }), facts('Rhystic Study'))).toBe(true)
  })

  it('keeps Permanent Fast Mana out of Clash and caps it at three for High-Power', () => {
    expect(breachesBracketTarget(3, totals(), facts('Mana Vault'))).toBe(true)
    expect(breachesBracketTarget(4, totals({ gc: 2, pfm: 2 }), facts('Mana Vault'))).toBe(false)
    expect(breachesBracketTarget(4, totals({ gc: 3, pfm: 3 }), facts('Mana Vault'))).toBe(true)
    expect(breachesBracketTarget(4, totals({ gc: 6 }), facts('Rhystic Study'))).toBe(true)
  })

  it('blocks land denial below Unlimited', () => {
    const mld = facts('Armageddon', 'Destroy all lands.')
    expect(breachesBracketTarget(4, totals(), mld)).toBe(true)
    expect(breachesBracketTarget(5, totals(), mld)).toBe(false)
  })

  it('allows one extra-turn card from Bracket 2 and only High-Power allows a second', () => {
    const turn = facts('Time Warp', 'Target player takes an extra turn after this one.')
    expect(breachesBracketTarget(1, totals(), turn)).toBe(true)
    expect(breachesBracketTarget(2, totals(), turn)).toBe(false)
    expect(breachesBracketTarget(3, totals({ extraTurns: 1 }), turn)).toBe(true)
    expect(breachesBracketTarget(4, totals({ extraTurns: 1 }), turn)).toBe(false)
  })

  it('never blocks a card that spends no allowance, even in a deck already over its cap', () => {
    expect(breachesBracketTarget(3, totals({ gc: 9, pfm: 4, mld: 2 }), facts('Forest'))).toBe(false)
    expect(breachesBracketTarget(null, totals(), facts('Mana Vault'))).toBe(false)
  })

  it('checks a package in order, so two Game Changers cannot share one open slot', () => {
    const two = [facts('Rhystic Study'), facts('Cyclonic Rift')]
    expect(fitsBracketTotals(3, totals({ gc: 2 }), two)).toBe(false)
    expect(fitsBracketTotals(3, totals({ gc: 1 }), two)).toBe(true)
    expect(fitsBracketTotals(3, totals(), [])).toBe(true)
  })
})

describe('planTwoCardComboDrops', () => {
  const combo = (...names) => ({ uses: names.map(name => ({ card: { name } })) })

  it('drops the piece this run added and keeps the owner\'s card', () => {
    const r = planTwoCardComboDrops({
      included: [combo('Dramatic Reversal', 'Isochron Scepter')],
      removable: new Map([['Isochron Scepter', 'row-2']]),
    })
    expect(r.dropIds).toEqual(['row-2'])
    expect(r.droppedNames).toEqual(['Isochron Scepter'])
    expect(r.kept).toEqual([])
  })

  it('prefers a piece shared by several pairs so one cut breaks them all', () => {
    const r = planTwoCardComboDrops({
      included: [combo('Thassa\'s Oracle', 'Demonic Consultation'), combo('Thassa\'s Oracle', 'Tainted Pact')],
      removable: new Map([['Thassa\'s Oracle', 'a'], ['Demonic Consultation', 'b'], ['Tainted Pact', 'c']]),
    })
    expect(r.dropIds).toEqual(['a'])
  })

  it('ignores three-card combos and duplicate pairs', () => {
    const r = planTwoCardComboDrops({
      included: [combo('A', 'B', 'C'), combo('Kiki-Jiki, Mirror Breaker', 'Zealous Conscripts'), combo('Zealous Conscripts', 'Kiki-Jiki, Mirror Breaker')],
      removable: new Map([['Zealous Conscripts', 'z'], ['A', 'x']]),
    })
    expect(r.dropIds).toEqual(['z'])
  })

  it('reports a pair made only of the deck\'s own cards as kept', () => {
    const r = planTwoCardComboDrops({ included: [combo('Exquisite Blood', 'Sanguine Bond')], removable: new Map() })
    expect(r.dropIds).toEqual([])
    expect(r.kept).toEqual([['Exquisite Blood', 'Sanguine Bond']])
  })
})

describe('planComboCompletion bracket allowance', () => {
  const a = { id: 'a', uses: ['A', 'B', 'X'], missing: [{ name: 'B', owned: true }] }
  const c = { id: 'c', uses: ['C', 'D', 'Y'], missing: [{ name: 'D', owned: true }] }

  it('skips a combo whose pieces the bracket cannot take and tries the next', () => {
    const seen = []
    const r = planComboCompletion({
      almostCombos: [a, c], targetBracket: 3, source: 'owned',
      fitsBracket: (newNames, accepted) => { seen.push([newNames, accepted]); return !newNames.includes('B') },
    })
    expect(r.pieces.map(p => p.name)).toEqual(['D'])
    expect(seen).toEqual([[['B'], []], [['D'], []]])
  })
})
