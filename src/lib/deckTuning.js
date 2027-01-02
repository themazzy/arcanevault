// Tune deck — paired swaps for a complete deck, within or across Commander
// Brackets (plan §6.5). Pure: the Build Assistant supplies the deck rows and the
// candidate pools it already ranks, and this module decides which copies go and
// what replaces each one. The caller copies only the reviewed swaps.
//
// Four goals:
//   down      — move to a lower bracket. Every blocker of the destination's
//               limits must go (Game Changers over the cap, Permanent Fast Mana,
//               two-card combos, extra turns, mass land denial), one swap each,
//               choosing cuts that clear several conflicts at once.
//   up        — move to a higher bracket. The destination's caps are permission,
//               not a quota: swaps are ranked by how much stronger the incoming
//               card is, never by whether it spends an allowance.
//   stronger  — stay in the current bracket and upgrade the weakest slots,
//               optionally only in one focus role.
//   softer    — stay in the current bracket and replace what makes games
//               abrupt or repetitive (combo pieces, extra turns, tutors, fast
//               mana, Game Changers) with plain cards that do the same job.
//
// Rules that hold for every goal:
//   • The command zone and any card the owner keeps are never cut.
//   • A replacement fills the same role, land for land. Nothing is swapped for
//     a card already in the deck or one the owner rejected.
//   • An incoming card must fit the goal's bracket limits counted over the
//     finished list (deck − cuts + picks), the same deck-wide running totals
//     Auto Build uses.
//   • A card with no ranking data is never treated as weak: missing EDHREC or
//     Recommander data is not evidence (plan §6.5, step 2).

import { BRACKET_LIMITS } from './commanderBracketRules'
import { BASIC_LAND_BY_COLOR, breachesBracketTarget, EMPTY_BRACKET_TOTALS, fitsSpendLimit } from './deckBuildAssistant'
import { ROLE_LANDS, ROLE_WINCON } from './buildRoles'

export const TUNE_GOALS = Object.freeze({
  STRONGER: 'stronger',
  SOFTER: 'softer',
  UP: 'up',
  DOWN: 'down',
})

export const TUNE_GOAL_LABELS = {
  stronger: 'Upgrade',
  softer: 'Power down',
  up: 'Raise bracket',
  down: 'Lower bracket',
}

// Optional suggestions are reviewed in batches. A bracket cut list is indivisible.
export const TUNE_BATCH_SIZE = 5

// A stronger/up swap must gain at least this much on recRank's 0–100 scale.
// Below it the two cards are a coin flip by our own ranking, and a swap that
// changes nothing measurable is churn the owner has to review for no reason.
export const MIN_STRENGTH_GAIN = 4

// Focus options for "stronger here". `lands` means fixing: basics out, lands
// that make more of the deck's colours in.
export const TUNE_FOCUS = Object.freeze({
  any: { label: 'All roles', role: null },
  ramp: { label: 'Ramp', role: 'Ramp' },
  draw: { label: 'Card draw', role: 'Draw' },
  removal: { label: 'Interaction', role: 'Removal' },
  protection: { label: 'Protection', role: 'Protection' },
  wincon: { label: 'Win cons', role: ROLE_WINCON },
  lands: { label: 'Mana fixing', role: ROLE_LANDS },
})

export const keyOfName = name => String(name || '').toLowerCase().split('//')[0].trim()

// A card's cached art or oracle data says nothing about available copies.
// Only free binder copies cost zero. Other placements can surface through
// the recommendation feeds, but require buying another copy.
export function tuneCandidatesForRole(role, source, stock) {
  const pool = source === 'owned' ? (role.ownedCandidates || [])
    : [...(role.ownedCandidates || []), ...(role.edhrecUpgrades || []), ...(role.recommenderUpgrades || [])]
  const entries = []
  for (const cand of pool) {
    const copies = stock.get(keyOfName(cand?.name))
    const owned = copies?.free > 0
    if (source === 'owned' && !owned) continue
    entries.push({ cand, owned, ownedElsewhere: !owned && copies?.other > 0 })
  }
  return entries
}

const BASIC_NAMES = new Set(['plains', 'island', 'swamp', 'mountain', 'forest', 'wastes',
  'snow-covered plains', 'snow-covered island', 'snow-covered swamp', 'snow-covered mountain', 'snow-covered forest'])
export const isBasicName = name => BASIC_NAMES.has(keyOfName(name))

// Bracket totals over a list of rows, counting each name once (analyzeBracket's
// rule: a second copy of a Game Changer is not a second Game Changer).
export function tuneTotals(rows) {
  const seen = new Set()
  const t = { ...EMPTY_BRACKET_TOTALS }
  for (const r of rows || []) {
    const k = keyOfName(r?.name)
    if (!k || seen.has(k)) continue
    seen.add(k)
    const f = r.facts || {}
    if (f.gc) t.gc++
    if (f.pfm) t.pfm++
    if (f.mld) t.mld++
    if (f.extraTurn) t.extraTurns++
    if (f.multiTurn) t.multiTurn++
  }
  return t
}

function withoutFacts(totals, facts) {
  if (!facts) return totals
  return {
    gc: totals.gc - (facts.gc ? 1 : 0),
    pfm: totals.pfm - (facts.pfm ? 1 : 0),
    mld: totals.mld - (facts.mld ? 1 : 0),
    extraTurns: totals.extraTurns - (facts.extraTurn ? 1 : 0),
    multiTurn: totals.multiTurn - (facts.multiTurn ? 1 : 0),
  }
}

function withFacts(totals, facts) {
  if (!facts) return totals
  return {
    gc: totals.gc + (facts.gc ? 1 : 0),
    pfm: totals.pfm + (facts.pfm ? 1 : 0),
    mld: totals.mld + (facts.mld ? 1 : 0),
    extraTurns: totals.extraTurns + (facts.extraTurn ? 1 : 0),
    multiTurn: totals.multiTurn + (facts.multiTurn ? 1 : 0),
  }
}

const hasAnyFact = f => !!(f && (f.gc || f.pfm || f.mld || f.extraTurn || f.multiTurn))

// Unique two-card pairs, as arrays of lowercased name keys.
function normalizePairs(pairs) {
  const seen = new Set()
  const out = []
  for (const names of pairs || []) {
    if (!names || names.length !== 2) continue
    const keys = names.map(keyOfName)
    const id = [...keys].sort().join('|')
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ keys, names })
  }
  return out
}

// The bracket a goal measures against: the destination for a move, the
// current bracket for a stay.
export function tuneLimitBracket(goal, current, target) {
  if (goal === TUNE_GOALS.UP || goal === TUNE_GOALS.DOWN) return target
  return current
}

// Which destinations a move can pick. Disabled at the ends (plan: "Disable
// impossible directions at the endpoints").
export function tuneTargetsFor(goal, current) {
  const c = Number(current) || 2
  if (goal === TUNE_GOALS.UP) return [1, 2, 3, 4, 5].filter(b => b > c)
  if (goal === TUNE_GOALS.DOWN) return [1, 2, 3, 4, 5].filter(b => b < c)
  return []
}

/**
 * Every card that stops the deck meeting `target`'s limits, as the smallest set
 * of cuts the rules allow.
 *
 * Returns { cuts: [{ row, reasons[] }], stuck: [{ name, reason }] } — `stuck`
 * lists conflicts that need a cut the owner has ruled out (a kept card, the
 * commander). A cut that clears several conflicts carries every reason.
 */
export function bracketBlockers({ rows = [], pairs = [], target, keepIds = new Set() }) {
  const lim = BRACKET_LIMITS[target]
  if (!lim) return { cuts: [], stuck: [] }
  const cutting = new Map() // row.id → { row, reasons }
  const stuck = []
  const cuttable = r => !r.isCommander && !keepIds.has(r.id)
  const cut = (row, reason) => {
    const hit = cutting.get(row.id)
    if (hit) { if (!hit.reasons.includes(reason)) hit.reasons.push(reason); return }
    cutting.set(row.id, { row, reasons: [reason] })
  }
  const isCut = row => cutting.has(row.id)
  // Weakest first; a card with no ranking data sorts as strong (it is not
  // evidence of weakness), and the name keeps the order reproducible.
  const weakestFirst = (a, b) => (strengthKey(a) - strengthKey(b)) || a.name.localeCompare(b.name)
  const unique = dedupeByName(rows)

  if (!lim.massLandDenial) {
    for (const r of unique.filter(r => r.facts?.mld)) {
      if (cuttable(r)) cut(r, 'Mass land denial')
      else stuck.push({ name: r.name, reason: 'Mass land denial' })
    }
  }

  const turns = unique.filter(r => r.facts?.extraTurn)
  if (target <= 1) {
    for (const r of turns) {
      if (cuttable(r)) cut(r, 'Extra turn (Exhibition plays none)')
      else stuck.push({ name: r.name, reason: 'Extra turn' })
    }
  } else if (!lim.multipleExtraTurns) {
    for (const r of turns.filter(r => r.facts.multiTurn)) {
      if (cuttable(r)) cut(r, 'Takes more than one extra turn')
      else stuck.push({ name: r.name, reason: 'Takes more than one extra turn' })
    }
  }

  // A zero cap makes the individual card mandatory. Clear it before
  // choosing a combo cut so we don't sacrifice its partner as well.
  for (const r of unique) {
    if (!cuttable(r)) continue
    if (r.facts?.pfm && lim.pfm === 0) cut(r, `Permanent Fast Mana (Bracket ${target} allows none)`)
    else if (r.facts?.gc && lim.gc === 0) cut(r, `Game Changer (Bracket ${target} allows none)`)
  }

  // Two-card combos, before the remaining caps.
  if (!lim.twoCardCombos) {
    const pairList = normalizePairs(pairs)
    const byKey = new Map(unique.map(r => [keyOfName(r.name), r]))
    const pairCount = new Map()
    for (const p of pairList) for (const k of p.keys) pairCount.set(k, (pairCount.get(k) || 0) + 1)
    for (const p of pairList) {
      const members = p.keys.map(k => byKey.get(k)).filter(Boolean)
      if (members.length < 2) continue // a piece is on the sideboard or already gone
      const label = `Two-card combo (${p.names.join(' + ')})`
      const alreadyCut = members.find(isCut)
      if (alreadyCut) { cut(alreadyCut, label); continue }
      const options = members.filter(cuttable).sort((a, b) =>
        ((pairCount.get(keyOfName(b.name)) || 0) - (pairCount.get(keyOfName(a.name)) || 0))
        || (hasAnyFact(b.facts) - hasAnyFact(a.facts))
        || weakestFirst(a, b))
      if (options.length) cut(options[0], label)
      else stuck.push({ name: p.names.join(' + '), reason: label })
    }
  }

  // A mandatory or combo cut may already have left just one extra turn.
  if (target > 1 && !lim.multipleExtraTurns) {
    const single = turns.filter(r => !r.facts.multiTurn && !isCut(r))
      .sort((a, b) => (cuttable(a) - cuttable(b)) || -weakestFirst(a, b))
    for (const r of single.slice(1)) {
      if (cuttable(r)) cut(r, 'A second extra-turn card')
      else stuck.push({ name: r.name, reason: 'A second extra-turn card' })
    }
  }

  // Permanent Fast Mana over the cap, then Game Changers over the cap (a PFM
  // cut spends both allowances, so it is counted first).
  const pfm = unique.filter(r => r.facts?.pfm)
  let pfmLeft = pfm.filter(r => !isCut(r)).length
  for (const r of pfm.filter(r => !isCut(r) && cuttable(r)).sort(weakestFirst)) {
    if (pfmLeft <= lim.pfm) break
    cut(r, lim.pfm === 0 ? `Permanent Fast Mana (Bracket ${target} allows none)` : `Permanent Fast Mana over ${lim.pfm}`)
    pfmLeft--
  }
  if (pfmLeft > lim.pfm) stuck.push({ name: 'Permanent Fast Mana', reason: `${pfmLeft} kept, Bracket ${target} allows ${lim.pfm}` })

  const gcs = unique.filter(r => r.facts?.gc)
  let gcLeft = gcs.filter(r => !isCut(r)).length
  for (const r of gcs.filter(r => !isCut(r) && cuttable(r)).sort(weakestFirst)) {
    if (gcLeft <= lim.gc) break
    cut(r, lim.gc === 0 ? `Game Changer (Bracket ${target} allows none)` : `Game Changer over ${lim.gc}`)
    gcLeft--
  }
  if (gcLeft > lim.gc) stuck.push({ name: 'Game Changers', reason: `${gcLeft} kept, Bracket ${target} allows ${lim.gc}` })

  return { cuts: [...cutting.values()], stuck }
}

function strengthKey(r) {
  // No data → treat as strong, so it is never the first thing judged weak.
  return r?.hasData === false || r?.strength == null ? 1000 : r.strength
}

function dedupeByName(rows) {
  const seen = new Set()
  const out = []
  for (const r of rows || []) {
    const k = keyOfName(r?.name)
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(r)
  }
  return out
}

// "Explosive" for the softer goal: what makes a game end abruptly or play out
// the same way each time. Ordered by how much a single card does that.
function softenReason(row, pairKeys) {
  const f = row.facts || {}
  if (pairKeys.has(keyOfName(row.name))) return { rank: 0, reason: 'Break up a two-card combo' }
  if (f.mld) return { rank: 1, reason: 'Mass land denial' }
  if (f.multiTurn) return { rank: 2, reason: 'Takes more than one extra turn' }
  if (f.extraTurn) return { rank: 3, reason: 'Extra turn' }
  if (row.tutor) return { rank: 4, reason: 'Run one fewer tutor' }
  if (f.pfm) return { rank: 5, reason: 'Cut a fast mana permanent' }
  if (row.fastMana) return { rank: 6, reason: 'Cut fast mana' }
  if (f.gc) return { rank: 7, reason: 'Game Changer' }
  return null
}

const isPlainCandidate = c => !hasAnyFact(c.facts) && !c.tutor && !c.fastMana

/**
 * Plan one Tune proposal.
 *
 * @param {Object} args
 * @param {string} args.goal         TUNE_GOALS value
 * @param {number} args.current      the deck's bracket as the owner plays it (declared, else estimate)
 * @param {number} [args.target]     destination for up/down
 * @param {Array}  args.rows         deck rows: { id, name, qty, role, isLand, isCommander,
 *                                   strength, hasData, facts, tutor, fastMana, colors? }
 * @param {Object} args.pools        role → candidates not in the deck, strongest first:
 *                                   { name, role, strength, hasData, facts, tutor, fastMana,
 *                                   isLand, owned, ownedElsewhere, colors?, cand }
 * @param {Array}  [args.pairs]      two-card combos complete in the deck, as name pairs
 * @param {Set}    [args.comboPieceNames] names in any complete combo, including longer ones
 * @param {Set}    [args.comboCompleters] lowercased names that would complete a two-card
 *                                   combo with the deck (Spellbook's "almost" list)
 * @param {Map}    [args.roleTargets] role → target count, for focus rebalancing
 * @param {string} [args.focus]      TUNE_FOCUS key (stronger only)
 * @param {number} [args.limit] optional suggestions to generate in this batch
 * @param {Set}    [args.keepIds]    deck row ids the owner keeps
 * @param {Set}    [args.rejected]   lowercased incoming names the owner rejected
 * @param {string} [args.fillerBasic] basic land used when a move down finds no replacement
 * @param {Map}    [args.basicStock] selected binder stock for basic lands, when restricted to binders
 * @param {Array}  [args.deckColors] the commander's colours, for fixing
 * @param {number} [args.spendLimit] most to spend on incoming cards you don't own; null = no limit.
 *                                   Hard: an unowned card with no price never fits it.
 * @param {Function} [args.priceOf]  (candidate) => price of one copy, null/undefined when unknown
 */
export function planDeckTuning({
  goal,
  current,
  target = null,
  rows = [],
  pools = {},
  pairs = [],
  comboPieceNames = null,
  comboCompleters = new Set(),
  roleTargets = new Map(),
  focus = 'any',
  limit = TUNE_BATCH_SIZE,
  keepIds = new Set(),
  rejected = new Set(),
  fillerBasic = null,
  basicStock = null,
  deckColors = [],
  spendLimit = null,
  priceOf = () => null,
} = {}) {
  const limitBracket = tuneLimitBracket(goal, current, target)
  const before = tuneTotals(rows)
  const base = { goal, current, target, limitBracket, before, swaps: [], stuck: [], skipped: [], overBudget: false, spent: 0 }
  if (!BRACKET_LIMITS[limitBracket]) return { ...base, status: 'invalid', message: 'Pick a bracket.' }
  if ((goal === TUNE_GOALS.DOWN && !(target < current)) || (goal === TUNE_GOALS.UP && !(target > current))) {
    return { ...base, status: 'invalid', message: `Choose a bracket ${goal === TUNE_GOALS.UP ? 'above' : 'below'} ${current}.` }
  }
  const lim = BRACKET_LIMITS[limitBracket]
  const deckKeys = new Set(rows.map(r => keyOfName(r.name)))
  const used = new Set() // incoming names already picked
  const pairList = normalizePairs(pairs)
  const pairKeys = new Set(pairList.flatMap(p => p.keys))
  // A move down to 1–3 or any stay at 1–3 may not build a new two-card combo.
  const blockCompleters = !lim.twoCardCombos
  let totals = before
  // An incoming card without a free binder copy costs its full price.
  const costOf = c => (c.owned ? 0 : priceOf(c))

  // `preCounted`: the row's facts are already out of the running totals (a
  // move down removes every blocker before choosing replacements).
  const candidateOk = (c, { forRow, plainOnly = false, preCounted = false, noFacts = false }) => {
    const k = keyOfName(c.name)
    if (!k || deckKeys.has(k) || used.has(k) || rejected.has(k)) return false
    if (!!c.isLand !== !!forRow.isLand) return false
    if ((blockCompleters || plainOnly) && comboCompleters.has(k)) return false
    if (plainOnly && !isPlainCandidate(c)) return false
    if (noFacts && hasAnyFact(c.facts)) return false
    // Bracket fit against the list with this row's card already gone.
    const t = preCounted ? totals : withoutFacts(totals, forRow.facts)
    if (breachesBracketTarget(limitBracket, t, c.facts)) return false
    if (!fitsSpendLimit(spendLimit, base.spent, costOf(c))) { base.overBudget = true; return false }
    return true
  }

  // Cross-role swaps need an explicit focus and a surplus in the donor role.
  const poolFor = row => pools[row.isLand ? ROLE_LANDS : row.role] || []

  const take = (row, cand, reason, extra = {}) => {
    used.add(keyOfName(cand.name))
    if (!extra.filler) base.spent += costOf(cand) || 0
    totals = withFacts(extra.preCounted ? totals : withoutFacts(totals, row.facts), cand.facts)
    base.swaps.push({
      key: `${row.id}#${base.swaps.filter(s => s.id === row.id).length}`,
      id: row.id,
      out: { id: row.id, name: row.name, role: row.isLand ? ROLE_LANDS : row.role, strength: row.strength, hasData: row.hasData, facts: row.facts },
      in: {
        name: cand.name, role: cand.role || (row.isLand ? ROLE_LANDS : row.role),
        strength: cand.strength, hasData: cand.hasData, facts: cand.facts,
        owned: !!cand.owned, ownedElsewhere: !!cand.ownedElsewhere, filler: !!extra.filler, cand: cand.cand || null,
      },
      reason,
      inReason: extra.inReason || null,
      gain: (cand.strength != null && row.strength != null) ? cand.strength - row.strength : null,
    })
  }

  if (goal === TUNE_GOALS.DOWN) {
    const { cuts, stuck } = bracketBlockers({ rows, pairs, target, keepIds })
    base.stuck = stuck
    if (!cuts.length && !stuck.length) {
      return {
        ...base,
        status: 'none',
        message: `No cuts needed for the Bracket ${target} card limits.`,
        after: totals,
      }
    }
    // Take every blocker out of the running totals first, so each replacement
    // is judged against the finished list rather than one still holding the
    // other blockers.
    for (const { row } of cuts) totals = withoutFacts(totals, row.facts)
    // Reserve basics already in the list and spend each spare copy once.
    const basics = new Map()
    for (const name of [fillerBasic, ...deckColors.map(c => BASIC_LAND_BY_COLOR[c]), 'Wastes']) {
      if (!name || rejected.has(keyOfName(name))) continue
      basics.set(name, basicStock ? (basicStock.get(keyOfName(name))?.free || 0) : Infinity)
    }
    for (const r of rows) {
      if (basics.has(r.name)) basics.set(r.name, basics.get(r.name) - (r.qty || 1))
    }
    for (const { row, reasons } of cuts) {
      const reason = reasons.join(' · ')
      // A move down never spends an allowance it just freed: swapping one
      // Game Changer for another leaves the deck at the cap it was asked to
      // leave behind (plan §6.5: Consultation → non-GC selection).
      // A plain card first, so a move down doesn't bring in what Power down
      // would take out next (Mana Vault → Dark Ritual 17 times in the
      // 2027-01-02 simulation); any card without a bracket marker after that.
      const pool = poolFor(row)
      const pick = pool.find(c => isPlainCandidate(c) && candidateOk(c, { forRow: row, preCounted: true, noFacts: true }))
        || pool.find(c => candidateOk(c, { forRow: row, preCounted: true, noFacts: true }))
      if (pick) {
        take(row, pick, reason, { preCounted: true, inReason: sameRoleReason(row, pick) })
        continue
      }
      const basic = (row.isLand || fillerBasic) && [...basics.keys()].find(name => basics.get(name) > 0)
      if (!basic) {
        base.skipped.push({ name: row.name, reason: `No replacement for ${row.role} fits Bracket ${target}` })
        continue
      }
      basics.set(basic, basics.get(basic) - 1)
      take(row, { name: basic, isLand: true, strength: null, hasData: false, facts: null, role: ROLE_LANDS, owned: true }, reason, {
        preCounted: true,
        filler: true,
        inReason: 'A basic land keeps the deck at full size when no other replacement fits.',
      })
    }
    const status = stuck.length || base.skipped.length ? 'blocked' : 'ready'
    const message = stuck.length
      ? `Bracket ${target} still needs a cut. ${stuck.map(s => `${s.name} (${s.reason})`).join(', ')}.${keepIds.size ? ' Check kept cards in Build Assistant.' : ''}`
      : base.skipped.length && basicStock
        ? `No replacement in your selected binders for ${base.skipped.map(s => s.name).join(', ')}. Try All suggestions.`
      : base.skipped.length
        ? `No replacement found for ${base.skipped.map(s => s.name).join(', ')} within these limits${base.overBudget ? ', including your spending limit' : ''}.`
        : null
    return { ...base, status, message, after: totals, needed: base.swaps.length }
  }

  if (goal === TUNE_GOALS.SOFTER) {
    const ordered = rows
      .filter(r => !r.isCommander && !keepIds.has(r.id))
      .map(r => ({ row: r, soft: softenReason(r, pairKeys) }))
      .filter(x => x.soft)
      .sort((a, b) => (a.soft.rank - b.soft.rank) || (strengthKey(a.row) - strengthKey(b.row)) || a.row.name.localeCompare(b.row.name))
    // Keep a plan: never cut the deck's last two win conditions.
    let winconsLeft = rows.filter(r => !r.isCommander && r.role === ROLE_WINCON).length
    const brokenPairs = new Set()
    for (const { row, soft } of ordered) {
      if (base.swaps.length >= limit) break
      if (soft.rank === 0) {
        // One piece breaks a pair; the partner stays.
        const pk = pairList.filter(p => p.keys.includes(keyOfName(row.name)))
        if (pk.every(p => brokenPairs.has(p.keys.join('|')))) continue
      }
      const pick = poolFor(row).find(c => candidateOk(c, { forRow: row, plainOnly: true }))
      if (!pick) { base.skipped.push({ name: row.name, reason: `No plain ${row.isLand ? 'land' : row.role} replacement in your pool` }); continue }
      // A plain win condition in its place keeps the plan. Skipping every
      // win-condition cut left Time Stretch in a deck it kept at B4 while
      // Power down cut only Sol Ring (2027-01-02 simulation, 13 of 188 runs).
      const losesWincon = row.role === ROLE_WINCON && pick.role !== ROLE_WINCON
      if (losesWincon && winconsLeft <= 2) continue
      take(row, pick, soft.reason, { inReason: sameRoleReason(row, pick) })
      if (losesWincon) winconsLeft--
      for (const p of pairList) if (p.keys.includes(keyOfName(row.name))) brokenPairs.add(p.keys.join('|'))
    }
    return finish(base, totals, 'No more swaps for tutors, fast mana, extra turns or combo pieces with these picks.')
  }

  // stronger / up — upgrades by strength gain.
  const focusRole = goal === TUNE_GOALS.STRONGER ? (TUNE_FOCUS[focus]?.role || null) : null
  if (focusRole === ROLE_LANDS) return planFixing({ base, rows, pools, keepIds, limit, deckColors, candidateOk, take, totalsRef: () => totals })

  const cuttable = rows.filter(r => !r.isCommander && !keepIds.has(r.id)
    && r.hasData !== false && r.strength != null
    && !pairKeys.has(keyOfName(r.name)) && !comboPieceNames?.has(keyOfName(r.name))
    && !(r.isLand && isBasicName(r.name)))
  const cutIds = new Set()

  // Raise bracket: first bring in the Game Changers the destination needs,
  // so the estimate lands there. Upgrades by strength alone never got there:
  // the biggest gains are staples, and a 2027-01-02 run over 19 precons
  // needed 7–40 accepted swaps before the number moved (0 of 102 first
  // batches did). The bracket cards are one indivisible set, like a move
  // down's cuts; upgrades fill whatever the batch has left.
  let anchorNote = null
  if (goal === TUNE_GOALS.UP) {
    const anchors = planBracketAnchors({
      target, pairCount: pairList.length, totals, rows: cuttable, pools, spent: base.spent, spendLimit, costOf,
      nameOk: c => {
        const k = keyOfName(c.name)
        return !!k && !deckKeys.has(k) && !used.has(k) && !rejected.has(k) && !(blockCompleters && comboCompleters.has(k))
      },
    })
    if (anchors.overBudget) base.overBudget = true
    for (const { row, cand } of anchors.picks) {
      cutIds.add(row.id)
      take(row, cand, `Reach Bracket ${target}`, { inReason: anchorReason(cand, target) })
    }
    if (anchors.short) {
      anchorNote = base.overBudget
        ? `Your spending limit holds back the Game Changers Bracket ${target} needs. These upgrades fit its limits.`
        : `Not enough Game Changers in your pool to reach Bracket ${target}. These upgrades fit its limits.`
    }
  }
  const upgradeLimit = Math.max(0, limit - base.swaps.length)
  // An upgrade never lowers the estimate. Swapping the deck's own Mana Vault
  // for a higher-ranked Mind Stone reads as an upgrade by rank, but it takes
  // the deck out of the bracket it was raised to (2027-01-02 simulation: a
  // B5 deck fell back to B4 after the eighth batch of more suggestions).
  const keepsBracket = (row, c) => !hasAnyFact(row.facts)
    || bracketFromTotals(withFacts(withoutFacts(totals, row.facts), c.facts), pairList.length) >= bracketFromTotals(totals, pairList.length)
  // Rows in roles over their target can give a slot to the focus role.
  const roleCounts = new Map()
  for (const r of rows) if (!r.isCommander) roleCounts.set(r.isLand ? ROLE_LANDS : r.role, (roleCounts.get(r.isLand ? ROLE_LANDS : r.role) || 0) + (r.qty || 1))
  const surplus = role => (roleCounts.get(role) || 0) - (roleTargets.get(role) ?? Infinity)

  const options = []
  for (const row of cuttable) {
    if (cutIds.has(row.id)) continue
    const role = row.isLand ? ROLE_LANDS : row.role
    if (focusRole && role !== focusRole && !(surplus(role) > 0 && !row.isLand)) continue
    if (row.isLand) continue // lands are judged by fixing, not rank (see planFixing)
    const pool = focusRole ? (pools[focusRole] || []) : poolFor(row)
    // The best upgrade this row could get, to order the greedy pass below.
    const best = pool.find(c => c.hasData !== false && c.strength != null && keepsBracket(row, c) && candidateOk(c, { forRow: row }))
    const gain = best ? best.strength - row.strength : -Infinity
    if (gain >= MIN_STRENGTH_GAIN) options.push({ row, gain })
  }
  // Greedy by gain: the weakest slot with the best upgrade goes first. Each
  // pass re-checks the candidate against the running totals, since an earlier
  // pick may have spent the allowance it needed.
  const rowsByGain = options.sort((a, b) => (b.gain - a.gain) || a.row.name.localeCompare(b.row.name)).map(o => o.row)
  const anchorCount = base.swaps.length
  for (const row of rowsByGain) {
    if (base.swaps.length - anchorCount >= upgradeLimit) break
    const role = row.role
    const pool = focusRole ? (pools[focusRole] || []) : poolFor(row)
    const pick = pool.find(c => c.hasData !== false && c.strength != null
      && c.strength - row.strength >= MIN_STRENGTH_GAIN && keepsBracket(row, c) && candidateOk(c, { forRow: row }))
    if (!pick) continue
    const rebalance = focusRole && role !== focusRole
    // A donor role gives slots only while it is still over its target: the
    // counts move with every rebalance, so a role one card over loses one.
    if (rebalance) {
      if (!(surplus(role) > 0)) continue
      roleCounts.set(role, (roleCounts.get(role) || 0) - 1)
      roleCounts.set(focusRole, (roleCounts.get(focusRole) || 0) + 1)
    }
    const newRole = focusRole || pick.role || role
    const reason = newRole !== role ? `Make room for more ${roleLabel(newRole)}` : `Upgrade ${roleLabel(role)}`
    const inReason = rebalance
      ? `You’re above your ${roleLabel(role)} target. Cutting ${row.name} makes room for ${pick.name}.`
      : newRole !== role
        ? sameRoleReason(row, pick)
        : `${pick.name} ranks higher than ${row.name} for this commander.`
    take(row, { ...pick, role: newRole }, reason, { inReason })
  }
  const done = finish(base, totals, goal === TUNE_GOALS.UP
    ? (anchorNote || `No upgrades found for Bracket ${target} with these cards.`)
    : 'No upgrades found. Try another role or change your card pool.')
  return anchorNote && done.status === 'ready' ? { ...done, message: anchorNote } : done
}

// The bracket the estimator reads from these totals alone (analyzeBracket's
// thresholds; combos count through `pairs`).
export function bracketFromTotals(t, pairCount = 0) {
  if (t.mld > 0 || t.gc >= 7 || t.pfm >= 4) return 5
  if (t.gc >= 4 || t.pfm >= 1 || t.multiTurn > 0 || t.extraTurns >= 2 || pairCount > 0) return 4
  if (t.gc >= 1) return 3
  return 2
}

// Raise bracket climbs by Game Changers only. Land denial and extra turns
// also raise the estimate, but they change how the deck plays rather than how
// strong it is, so Tune never adds them to climb. Two routes reach 4 and 5:
// enough Game Changers (4 / 7), or enough Permanent Fast Mana (1 / 4, each also
// a Game Changer). The route with fewer swaps wins, the stronger set on a tie,
// so a deck changes as little as the bracket allows.
const ANCHOR_ROUTES = {
  3: [{ key: 'gc', need: 1 }],
  4: [{ key: 'gc', need: 4 }, { key: 'pfm', need: 1 }],
  5: [{ key: 'gc', need: 7 }, { key: 'pfm', need: 4 }],
}

// Each pick replaces the weakest cuttable nonland card with no bracket marker,
// same role first. Every pick is checked against the target's caps and the
// spending limit as a running total, so the set is valid as a whole.
function planBracketAnchors({ target, pairCount, totals, rows, pools, spent, spendLimit, costOf, nameOk }) {
  const none = { picks: [], short: false, overBudget: false }
  if (bracketFromTotals(totals, pairCount) >= target) return none
  const free = rows.filter(r => !r.isLand && !hasAnyFact(r.facts))
    .sort((a, b) => (a.strength - b.strength) || a.name.localeCompare(b.name))
  const seen = new Set()
  const candidates = Object.values(pools).flat()
    .filter(c => c?.facts?.gc && !c.isLand && nameOk(c))
    .sort((a, b) => ((b.strength ?? -1) - (a.strength ?? -1)) || a.name.localeCompare(b.name))
    .filter(c => { const k = keyOfName(c.name); if (seen.has(k)) return false; seen.add(k); return true })
  let overBudget = false
  const routes = []
  for (const route of ANCHOR_ROUTES[target] || []) {
    let t = { ...totals }
    let money = spent
    const picks = []
    const open = [...free]
    const eligible = candidates.filter(c => route.key !== 'pfm' || c.facts.pfm)
    const costs = new Map(eligible.map(c => [c, costOf(c)]))
    for (let i = 0; i < eligible.length; i++) {
      const c = eligible[i]
      if (bracketFromTotals(t, pairCount) >= target) break
      if (breachesBracketTarget(target, t, c.facts)) continue
      const cost = costs.get(c)
      if (!fitsSpendLimit(spendLimit, money, cost)) { overBudget = true; continue }
      // Strongest first, but never so dear that the rest of the route can't be
      // paid for: keep back what the cheapest remaining picks would cost.
      if (spendLimit != null) {
        const after = { ...t, gc: t.gc + 1, pfm: t.pfm + (c.facts.pfm ? 1 : 0) }
        const still = bracketFromTotals(after, pairCount) >= target ? 0 : Math.max(0, route.need - after[route.key])
        if (still > 0) {
          const rest = eligible.slice(i + 1).map(x => costs.get(x))
            .filter(v => v != null && Number.isFinite(v)).sort((a, b) => a - b)
          if (rest.length < still || !fitsSpendLimit(spendLimit, money + cost, rest.slice(0, still).reduce((s, v) => s + v, 0))) {
            overBudget = true
            continue
          }
        }
      }
      const at = open.findIndex(r => r.role === c.role)
      const idx = at >= 0 ? at : (open.length ? 0 : -1)
      if (idx < 0) break
      const [row] = open.splice(idx, 1)
      picks.push({ row, cand: c })
      money += cost || 0
      t = { ...t, gc: t.gc + 1, pfm: t.pfm + (c.facts.pfm ? 1 : 0) }
    }
    if (bracketFromTotals(t, pairCount) >= target) routes.push(picks)
  }
  if (!routes.length) return { picks: [], short: true, overBudget }
  const strength = picks => picks.reduce((s, p) => s + (p.cand.strength ?? 0), 0)
  routes.sort((a, b) => (a.length - b.length) || (strength(b) - strength(a)))
  return { picks: routes[0], short: false, overBudget: false }
}

function anchorReason(cand, target) {
  return cand.facts?.pfm
    ? `${cand.name} is Permanent Fast Mana, which Bracket ${target} allows.`
    : `${cand.name} is a Game Changer, which Bracket ${target} allows.`
}

function finish(base, totals, emptyMessage) {
  if (!base.swaps.length) {
    const held = base.overBudget ? ' Your spending limit held back cards that would otherwise fit.' : ''
    return { ...base, status: 'none', message: emptyMessage + held, after: totals }
  }
  return { ...base, status: 'ready', message: null, after: totals }
}

function roleLabel(role) {
  return ({ [ROLE_WINCON]: 'win conditions', Draw: 'card draw', 'Board Wipe': 'board wipes' })[role] || role.toLowerCase()
}

function sameRoleReason(row, pick) {
  if (row.isLand) return `You keep the same land count with ${pick.name}.`
  if (pick.role && pick.role !== row.role) return `${pick.name} adds ${roleLabel(pick.role)} in place of ${roleLabel(row.role)}.`
  return `${pick.name} takes ${row.name}’s place without cutting back on ${roleLabel(row.role)}.`
}

// Stronger, focus "Mana fixing": basics out, lands that produce two or more of
// the deck's colours in. Land candidates arrive ordered by the colours the deck
// is short of, which is the order to spend them.
function planFixing({ base, rows, pools, keepIds, limit, deckColors, candidateOk, take, totalsRef }) {
  const colors = new Set(deckColors || [])
  if (colors.size < 2) return { ...base, status: 'none', message: 'Mana fixing is available for multicolor decks.', after: totalsRef() }
  // One copy per basic name per swap; most-numerous basic first.
  const basics = rows.filter(r => !r.isCommander && r.isLand && isBasicName(r.name) && !keepIds.has(r.id))
    .sort((a, b) => ((b.qty || 1) - (a.qty || 1)) || a.name.localeCompare(b.name))
  if (!basics.length) return { ...base, status: 'none', message: 'No basic lands left to upgrade.', after: totalsRef() }
  const remaining = new Map(basics.map(b => [b.id, b.qty || 1]))
  const pool = (pools[ROLE_LANDS] || []).filter(c => (c.colors || []).filter(x => colors.has(x)).length >= 2)
  let i = 0
  for (const cand of pool) {
    if (base.swaps.length >= limit) break
    // Cycle through basics so one colour isn't drained first.
    let row = null
    for (let n = 0; n < basics.length; n++) {
      const b = basics[(i + n) % basics.length]
      if ((remaining.get(b.id) || 0) > 0) { row = b; i = (i + n + 1) % basics.length; break }
    }
    if (!row) break
    if (!candidateOk(cand, { forRow: row })) continue
    remaining.set(row.id, remaining.get(row.id) - 1)
    const names = { W: 'white', U: 'blue', B: 'black', R: 'red', G: 'green' }
    const made = (cand.colors || []).filter(x => colors.has(x)).map(c => names[c] || c)
    take(row, cand, 'Improve mana fixing', { inReason: `${cand.name} can produce ${made.join(' or ')} mana.` })
  }
  return finish(base, totalsRef(), 'No available lands produce two or more of your colors.')
}

/**
 * The card list a proposal would leave, for analyzeBracket. `cards` are the
 * analyzer rows of the current deck ({ id, name, oracle_text, cmc, qty });
 * `swaps` take one copy out and put the incoming card in. `comboCardLists`
 * keeps only combos with no piece cut — a new combo an incoming card might
 * complete is unknown until the proposal is checked with Spellbook.
 */
export function proposedBracketInput({ cards = [], swaps = [], comboCardLists = null, oracleOf = () => '' }) {
  const outQty = new Map()
  for (const s of swaps) outQty.set(s.id, (outQty.get(s.id) || 0) + 1)
  const cutKeys = new Set()
  const next = []
  for (const c of cards) {
    const out = outQty.get(c.id) || 0
    const qty = (c.qty || 1) - out
    if (out > 0 && qty <= 0) cutKeys.add(keyOfName(c.name))
    if (qty > 0) next.push({ ...c, qty })
  }
  for (const s of swaps) next.push({ name: s.in.name, oracle_text: oracleOf(s.in) || '', cmc: s.in.cand?.cmc ?? 0, qty: 1 })
  const lists = comboCardLists == null ? null
    : comboCardLists.filter(names => !(names || []).some(n => cutKeys.has(keyOfName(n))))
  return { cards: next, comboCardLists: lists }
}

/**
 * The final deck_cards list for a saved copy: every row of the source with
 * swapped-out copies removed (a row at 0 is dropped, never written as 0) plus
 * the incoming cards. Pure so the save path and its test agree.
 */
export function applySwapsToRows(sourceRows = [], swaps = []) {
  const outQty = new Map()
  for (const s of swaps) outQty.set(s.id, (outQty.get(s.id) || 0) + 1)
  const kept = []
  for (const r of sourceRows) {
    const q = (r.qty || 1) - (outQty.get(r.id) || 0)
    if (q > 0) kept.push(q === (r.qty || 1) ? r : { ...r, qty: q })
  }
  return kept
}

// Fill a new batch, or try a different add for exactly one cut. Reserve each
// visible copy first, including cards the player kept, so another suggestion
// can't borrow its slot. Only selected adds spend money. The ordinary planner
// still enforces role, strength, combo and bracket constraints.
export function nextTuneSuggestions(args, { swaps, kept, rejected }, replace = null) {
  const { rows, pairs = [], goal, priceOf, spendLimit } = args
  const fixed = swaps.filter(s => s.key !== replace?.key)
  const remaining = applySwapsToRows(rows, fixed)
  const reserved = new Set(args.keepIds)
  const excluded = new Set(rejected)
  const copies = new Map()
  let budget = spendLimit

  if (replace) {
    excluded.add(keyOfName(replace.in.name))
    for (const row of remaining) if (row.id !== replace.id) reserved.add(row.id)
  }
  for (const s of fixed) {
    copies.set(s.id, (copies.get(s.id) || 0) + 1)
    excluded.add(keyOfName(s.out.name))
    if (!s.in.filler) excluded.add(keyOfName(s.in.name))
    // A lower bracket still requires every mandatory cut. Look for an
    // alternative assuming those cuts will be restored before saving.
    const active = !kept.has(s.key) || goal === TUNE_GOALS.DOWN
    const entry = active ? s.in : s.out
    if (active && budget != null && !entry.owned && !entry.filler) {
      const price = priceOf?.(entry)
      if (!fitsSpendLimit(budget, 0, price)) return []
      budget -= price
    }
    remaining.push({ ...entry, id: s.key, qty: 1, isLand: entry.role === ROLE_LANDS })
    reserved.add(s.key)
  }

  // A combo already offered for review shouldn't generate a second cut
  // for its other half when the player asks for more suggestions.
  const reviewedNames = new Set(fixed.map(s => keyOfName(s.out.name)))
  const next = planDeckTuning({
    ...args,
    rows: remaining,
    pairs: pairs.filter(pair => !pair.some(name => reviewedNames.has(keyOfName(name)))),
    keepIds: reserved,
    rejected: excluded,
    spendLimit: budget,
    limit: replace ? 1 : TUNE_BATCH_SIZE,
  })
  if (replace) {
    const match = next.swaps.find(s => s.id === replace.id)
    return match ? [{ ...match, key: replace.key }] : []
  }
  // The same land row can appear once per copy across several batches.
  return next.swaps.map(s => {
    const index = copies.get(s.id) || 0
    copies.set(s.id, index + 1)
    return { ...s, key: `${s.id}#${index}` }
  })
}

// A subset of an otherwise valid proposal can exceed a cap. For example,
// keeping one Game Changer may remove the allowance for another one.
export function tuneSelectionProblem(args, swaps, kept) {
  const { goal, current, target, rows, pairs, spendLimit, priceOf } = args
  const bracket = tuneLimitBracket(goal, current, target)
  const selected = swaps.filter(s => !kept.has(s.key))
  if (goal === TUNE_GOALS.DOWN && kept.size) {
    const required = swaps.filter(s => kept.has(s.key)).map(s => s.out.name)
    return `Bracket ${bracket} still needs a cut. Choose “Undo keep” for ${required.join(', ')} to continue.`
  }
  if (!selected.length) return null
  let spent = 0
  if (spendLimit != null) {
    for (const s of selected) {
      if (s.in.owned || s.in.filler) continue
      const price = priceOf?.(s.in)
      if (price == null) return `No price for ${s.in.name}. Keep ${s.out.name} or try another card.`
      if (!fitsSpendLimit(spendLimit, spent, price)) return 'These swaps exceed your budget. Keep a card or raise the spending limit.'
      spent += price
    }
  }
  const remaining = applySwapsToRows(rows, selected)
  if (goal === TUNE_GOALS.DOWN) {
    const { cuts, stuck } = bracketBlockers({ rows: remaining, pairs, target })
    if (cuts.length || stuck.length) {
      const names = [...cuts.map(c => c.row.name), ...stuck.map(s => s.name)]
      return `Bracket ${bracket} still needs a cut. Check ${names.join(', ')}.`
    }
  }
  let totals = tuneTotals(remaining)
  for (const s of selected) {
    if (breachesBracketTarget(bracket, totals, s.in.facts)) {
      return `${s.in.name} would put the deck over the Bracket ${bracket} limits. Try another card or undo a keep.`
    }
    totals = withFacts(totals, s.in.facts)
  }
  return null
}

/**
 * What a tuned copy is made of: the source rows after the swaps
 * (applySwapsToRows) and the cards still to resolve into new rows, one entry
 * per name with its combined quantity. An incoming basic land that the main
 * board already holds adds a copy to that row instead. Both rules exist for
 * the deck's unique (print, foil, board) index: two rows of one printing —
 * a kept row plus an incoming one, or two incoming fillers of a basic the
 * source never had — would fail the insert.
 */
export function planCopyRows(sourceRows = [], swaps = []) {
  const kept = applySwapsToRows(sourceRows, swaps).map(r => ({ ...r }))
  const incomingByKey = new Map()
  for (const s of swaps) {
    const name = s?.in?.name
    if (!name) continue
    if (isBasicName(name)) {
      const row = kept.find(r => !r.is_commander && (r.board || 'main') === 'main' && keyOfName(r.name) === keyOfName(name))
      if (row) { row.qty = (row.qty || 1) + 1; continue }
    }
    const entry = incomingByKey.get(keyOfName(name))
    if (entry) entry.qty += 1
    else incomingByKey.set(keyOfName(name), { name, qty: 1 })
  }
  const incoming = [...incomingByKey.values()]
  return { kept, incoming, incomingNames: incoming.map(e => e.name) }
}

/**
 * What applying the reviewed swaps to the deck itself sends to the
 * `apply_deck_tune` RPC: the copies to cut from each row (with the quantity
 * the row must still hold, so a deck edited since the preview refuses the
 * apply), copies to add to rows the deck already has, and the names still to
 * resolve into new rows. An incoming basic land joins the main-board row of
 * that land that survives the cuts, as in planCopyRows. A swap whose row is
 * no longer in the deck is reported in `missing`.
 */
export function planApplyRows(sourceRows = [], swaps = []) {
  const outQty = new Map()
  for (const s of swaps) if (s?.id) outQty.set(s.id, (outQty.get(s.id) || 0) + 1)
  const byId = new Map(sourceRows.map(r => [r.id, r]))
  const missing = [...outQty.keys()].filter(id => !byId.has(id))
  const cuts = [...outQty.entries()]
    .filter(([id]) => byId.has(id))
    .map(([id, qty]) => ({ id, qty, expected_qty: byId.get(id).qty || 1 }))

  const increases = new Map()
  const incomingByKey = new Map()
  for (const s of swaps) {
    const name = s?.in?.name
    if (!name) continue
    if (isBasicName(name)) {
      const row = sourceRows.find(r => !r.is_commander && (r.board || 'main') === 'main' && r.card_print_id
        && keyOfName(r.name) === keyOfName(name) && (r.qty || 1) - (outQty.get(r.id) || 0) > 0)
      if (row) {
        const entry = increases.get(row.id)
        if (entry) entry.qty += 1
        else increases.set(row.id, { card_print_id: row.card_print_id, foil: !!row.foil, qty: 1 })
        continue
      }
    }
    const entry = incomingByKey.get(keyOfName(name))
    if (entry) entry.qty += 1
    else incomingByKey.set(keyOfName(name), { name, qty: 1 })
  }
  const incoming = [...incomingByKey.values()]
  return { cuts, increases: [...increases.values()], incoming, incomingNames: incoming.map(e => e.name), missing }
}

/** One line for deck history and the undo record. */
export function tuneSummary({ goal, target = null, swaps = [] }) {
  const label = TUNE_GOAL_LABELS[goal] || 'Tune'
  const n = swaps.length
  return `${label}${target ? ` to ${target}` : ''} · ${n} swap${n === 1 ? '' : 's'}`
}
