import { describe, expect, it } from 'vitest'
import { binderStockByName } from './deckBuildAssistant'
import {
  applySwapsToRows,
  planCopyRows,
  planApplyRows,
  tuneSummary,
  bracketBlockers,
  MIN_STRENGTH_GAIN,
  nextTuneSuggestions,
  planDeckTuning,
  proposedBracketInput,
  tuneCandidatesForRole,
  tuneSelectionProblem,
  TUNE_GOALS,
  tuneTargetsFor,
  tuneTotals,
  bracketFromTotals as bracketOf,
} from './deckTuning'

const NO = { gc: false, pfm: false, mld: false, extraTurn: false, multiTurn: false }
const GC = { ...NO, gc: true }
const PFM = { ...NO, gc: true, pfm: true }
const TURN = { ...NO, extraTurn: true }
const MULTI = { ...NO, extraTurn: true, multiTurn: true }
const MLD = { ...NO, mld: true }

let nextId = 0
const row = (name, role, strength, facts = NO, extra = {}) => ({
  id: extra.id || `r${++nextId}`, name, role, qty: 1, isLand: role === 'Lands', isCommander: false,
  strength, hasData: true, facts, tutor: false, fastMana: false, ...extra,
})
const cand = (name, role, strength, facts = NO, extra = {}) => ({
  name, role, strength, hasData: true, facts, tutor: false, fastMana: false, isLand: role === 'Lands', owned: true, ...extra,
})

describe('Tune card pools', () => {
  const stock = binderStockByName({
    owned: [
      { id: 'mixed', name: 'Consider', qty: 2 },
      { id: 'allocated', name: 'Search for Azcanta // Azcanta, the Sunken Ruin', qty: 1 },
      { id: 'skipped', name: 'Opt', qty: 1 },
    ],
    folders: [{ id: 'available', type: 'binder' }, { id: 'skip', type: 'binder' }, { id: 'deck', type: 'deck' }],
    folderCards: [
      { card_id: 'mixed', folder_id: 'available', qty: 1 },
      { card_id: 'skipped', folder_id: 'skip', qty: 1 },
    ],
    skipIds: new Set(['skip']),
  })
  const role = {
    ownedCandidates: [{ name: 'Consider' }],
    edhrecUpgrades: [{ name: 'Search for Azcanta', sfCard: {} }, { name: 'Brainstorm', sfCard: {} }],
    recommenderUpgrades: [{ name: 'Opt' }],
  }

  it('uses only selected binder stock even if the candidate list includes a card in a deck', () => {
    const mixed = { ...role, ownedCandidates: [...role.ownedCandidates, ...role.edhrecUpgrades] }
    expect(tuneCandidatesForRole(mixed, 'owned', stock)).toEqual([
      { cand: { name: 'Consider' }, owned: true, ownedElsewhere: false },
    ])
  })

  it('marks allocated and skipped copies only when recommended and charges for a spare', () => {
    const entries = tuneCandidatesForRole(role, 'recommended', stock)
    expect(entries.map(e => [e.cand.name, e.owned, e.ownedElsewhere])).toEqual([
      ['Consider', true, false], ['Search for Azcanta', false, true],
      ['Brainstorm', false, false], ['Opt', false, true],
    ])
    const args = {
      goal: TUNE_GOALS.STRONGER, current: 3, rows: [row('Divination', 'Draw', 10)],
      pools: { Draw: [cand(entries[1].cand.name, 'Draw', 80, NO, entries[1])] },
      priceOf: () => 4,
    }
    expect(planDeckTuning({ ...args, spendLimit: 3 }).swaps).toHaveLength(0)
    const plan = planDeckTuning({ ...args, spendLimit: 4 })
    expect(plan.spent).toBe(4)
    expect(plan.swaps[0].in).toMatchObject({ owned: false, ownedElsewhere: true })
    expect(tuneSelectionProblem({ ...args, spendLimit: 3 }, plan.swaps, new Set())).toMatch(/exceed your budget/)
  })
})

describe('tuneTargetsFor', () => {
  it('offers only brackets on the chosen side', () => {
    expect(tuneTargetsFor(TUNE_GOALS.DOWN, 4)).toEqual([1, 2, 3])
    expect(tuneTargetsFor(TUNE_GOALS.UP, 4)).toEqual([5])
    expect(tuneTargetsFor(TUNE_GOALS.UP, 5)).toEqual([])
    expect(tuneTargetsFor(TUNE_GOALS.STRONGER, 3)).toEqual([])
  })
})

describe('tuneTotals', () => {
  it('counts each name once', () => {
    const t = tuneTotals([row('Ancient Tomb', 'Lands', 50, PFM), row('Ancient Tomb', 'Lands', 50, PFM), row('Rhystic Study', 'Draw', 80, GC)])
    expect(t).toMatchObject({ gc: 2, pfm: 1 })
  })
})

describe('bracketBlockers', () => {
  it('keeps the other extra turn when a combo cut already clears the limit', () => {
    const rows = [row('Time Warp', 'Synergy', 90, TURN), row('Other turn', 'Synergy', 40, TURN),
      row('Commander', 'Synergy', 90, NO, { isCommander: true })]
    const result = bracketBlockers({ rows, pairs: [['Time Warp', 'Commander']], target: 3 })
    expect(result.cuts.map(c => c.row.name)).toEqual(['Time Warp'])
  })

  it('cuts the mandatory fast mana piece instead of also cutting its weaker partner', () => {
    const rows = [row('Mana Vault', 'Ramp', 95, PFM), row('Partner', 'Synergy', 10, GC)]
    const result = bracketBlockers({ rows, pairs: [['Mana Vault', 'Partner']], target: 3 })
    expect(result.cuts.map(c => c.row.name)).toEqual(['Mana Vault'])
  })

  it('finds every conflict for B4 → B3 and lets one cut clear a combo and a cap', () => {
    const tomb = row('Ancient Tomb', 'Lands', 60, PFM)
    const thoracle = row("Thassa's Oracle", 'Game Plan / Win Cons', 70)
    const consult = row('Demonic Consultation', 'Synergy', 65, GC)
    const rows = [tomb, thoracle, consult, row('Rhystic Study', 'Draw', 90, GC), row('Cyclonic Rift', 'Removal', 85, GC)]
    const { cuts, stuck } = bracketBlockers({ rows, pairs: [["Thassa's Oracle", 'Demonic Consultation']], target: 3 })
    expect(stuck).toEqual([])
    const names = cuts.map(c => c.row.name).sort()
    // Consultation breaks the pair AND brings the Game Changers from 4 to 3.
    expect(names).toEqual(['Ancient Tomb', 'Demonic Consultation'])
  })

  it('reports a conflict that needs a kept card', () => {
    const a = row('Isochron Scepter', 'Synergy', 50)
    const b = row('Dramatic Reversal', 'Synergy', 50)
    const { cuts, stuck } = bracketBlockers({ rows: [a, b], pairs: [['Isochron Scepter', 'Dramatic Reversal']], target: 3, keepIds: new Set([a.id, b.id]) })
    expect(cuts).toEqual([])
    expect(stuck[0].reason).toMatch(/Two-card combo/)
  })

  it('keeps one ordinary extra turn through Bracket 3 and none at 1', () => {
    const t1 = row('Time Warp', 'Synergy', 70, TURN)
    const t2 = row('Temporal Manipulation', 'Synergy', 60, TURN)
    const m = row('Expropriate', 'Synergy', 80, MULTI)
    const at3 = bracketBlockers({ rows: [t1, t2, m], target: 3 }).cuts.map(c => c.row.name).sort()
    expect(at3).toEqual(['Expropriate', 'Temporal Manipulation'])
    const at1 = bracketBlockers({ rows: [t1], target: 1 }).cuts.map(c => c.row.name)
    expect(at1).toEqual(['Time Warp'])
  })

  it('never cuts the commander and cuts land denial below 5', () => {
    const cmd = row('Commander GC', 'Synergy', 90, GC, { isCommander: true })
    const ruin = row('Armageddon', 'Board Wipe', 40, MLD)
    const r = bracketBlockers({ rows: [cmd, ruin], target: 2 })
    expect(r.cuts.map(c => c.row.name)).toEqual(['Armageddon'])
    expect(r.stuck.map(s => s.name)).toEqual(['Game Changers'])
  })
})

describe('planDeckTuning — move down', () => {
  it('replaces each blocker with a same-role card that fits the destination', () => {
    const tomb = row('Ancient Tomb', 'Lands', 60, PFM)
    const consult = row('Demonic Consultation', 'Synergy', 65, GC)
    const thoracle = row("Thassa's Oracle", 'Game Plan / Win Cons', 70)
    const rows = [tomb, consult, thoracle, row('Rhystic Study', 'Draw', 90, GC), row('Cyclonic Rift', 'Removal', 85, GC), row('Island', 'Lands', null, NO, { qty: 20, hasData: false })]
    const pools = {
      Lands: [cand('Mana Vault', 'Lands', 99, PFM), cand('Watery Grave', 'Lands', 55, NO, { colors: ['U', 'B'] })],
      Synergy: [cand('Vampiric Tutor', 'Synergy', 90, GC), cand('Night’s Whisper', 'Synergy', 50)],
    }
    const p = planDeckTuning({ goal: TUNE_GOALS.DOWN, current: 4, target: 3, rows, pools, pairs: [["Thassa's Oracle", 'Demonic Consultation']] })
    expect(p.status).toBe('ready')
    const pairsOut = p.swaps.map(s => `${s.out.name}>${s.in.name}`).sort()
    expect(pairsOut).toEqual(['Ancient Tomb>Watery Grave', 'Demonic Consultation>Night’s Whisper'])
    expect(p.after).toMatchObject({ gc: 2, pfm: 0 })
  })

  it('shows all mandatory cuts even when more than five are required', () => {
    const rows = Array.from({ length: 7 }, (_, i) => row(`Changer ${i}`, 'Synergy', 50, GC))
    const pools = { Synergy: rows.map((_, i) => cand(`Plain ${i}`, 'Synergy', 40)) }
    const args = { goal: TUNE_GOALS.DOWN, current: 5, target: 2, rows, pools }
    const p = planDeckTuning(args)
    expect(p.status).toBe('ready')
    expect(p.swaps).toHaveLength(7)
    expect(tuneSelectionProblem(args, p.swaps, new Set())).toBeNull()
    expect(tuneSelectionProblem(args, p.swaps, new Set([p.swaps[3].key]))).toContain('Changer 3')
  })

  it('uses a basic land as filler only when told which, and blocks otherwise', () => {
    const rows = [row('Armageddon', 'Board Wipe', 40, MLD)]
    const blocked = planDeckTuning({ goal: TUNE_GOALS.DOWN, current: 5, target: 4, rows, pools: {} })
    expect(blocked.status).toBe('blocked')
    const filled = planDeckTuning({ goal: TUNE_GOALS.DOWN, current: 5, target: 4, rows, pools: {}, fillerBasic: 'Plains' })
    expect(filled.status).toBe('ready')
    expect(filled.swaps[0].in).toMatchObject({ name: 'Plains', filler: true })
  })

  it('reserves the deck’s basics and never fills required cuts with unavailable binder copies', () => {
    const args = {
      goal: TUNE_GOALS.DOWN, current: 4, target: 2, deckColors: ['W', 'U'], fillerBasic: 'Plains',
      rows: [row('Ancient Tomb', 'Lands', 60, PFM), row('Rhystic Study', 'Draw', 70, GC),
        row('Plains', 'Lands', null, NO, { qty: 4 })],
      basicStock: new Map([['plains', { free: 5, other: 2 }], ['island', { free: 0, other: 1 }]]),
    }
    const blocked = planDeckTuning(args)
    expect(blocked.swaps.map(s => s.in.name)).toEqual(['Plains'])
    expect(blocked.status).toBe('blocked')
    expect(blocked.message).toMatch(/Try All suggestions/)
    args.basicStock.set('island', { free: 1, other: 1 })
    const filled = planDeckTuning(args)
    expect(filled.status).toBe('ready')
    expect(filled.swaps.map(s => s.in.name)).toEqual(['Plains', 'Island'])
  })

  it('does not pick a card that would complete a two-card combo', () => {
    const rows = [row('Mana Crypt', 'Ramp', 99, PFM)]
    const pools = { Ramp: [cand('Basalt Monolith', 'Ramp', 80), cand('Mind Stone', 'Ramp', 50)] }
    const p = planDeckTuning({ goal: TUNE_GOALS.DOWN, current: 4, target: 3, rows, pools, comboCompleters: new Set(['basalt monolith']) })
    expect(p.swaps[0].in.name).toBe('Mind Stone')
  })

  it('says so when nothing measurable is in the way', () => {
    const p = planDeckTuning({ goal: TUNE_GOALS.DOWN, current: 3, target: 2, rows: [row('Llanowar Elves', 'Ramp', 50)], pools: {} })
    expect(p.status).toBe('none')
  })
})

describe('planDeckTuning — stronger and move up', () => {
  const base = () => [
    row('Weak Draw', 'Draw', 20),
    row('Fine Draw', 'Draw', 70),
    row('Weak Ramp', 'Ramp', 30),
    row('No Data Card', 'Ramp', 0, NO, { hasData: false }),
  ]
  it('upgrades the weakest slots by gain and never cuts a card with no data', () => {
    const pools = { Draw: [cand('Great Draw', 'Draw', 80)], Ramp: [cand('Great Ramp', 'Ramp', 75)] }
    const p = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 3, rows: base(), pools })
    expect(p.swaps.map(s => `${s.out.name}>${s.in.name}`)).toEqual(['Weak Draw>Great Draw', 'Weak Ramp>Great Ramp'])
  })

  it('ignores gains below the threshold', () => {
    const pools = { Draw: [cand('Barely Better', 'Draw', 20 + MIN_STRENGTH_GAIN - 1)] }
    const p = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 3, rows: [row('Weak Draw', 'Draw', 20)], pools })
    expect(p.status).toBe('none')
  })

  it('stays inside the current bracket: no Game Changer at Bracket 2', () => {
    const pools = { Draw: [cand('Rhystic Study', 'Draw', 95, GC), cand('Phyrexian Arena', 'Draw', 60)] }
    const p = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 2, rows: [row('Weak Draw', 'Draw', 20)], pools })
    expect(p.swaps[0].in.name).toBe('Phyrexian Arena')
  })

  it('moving up may spend the higher caps', () => {
    const pools = { Draw: [cand('Rhystic Study', 'Draw', 95, GC), cand('Phyrexian Arena', 'Draw', 60)] }
    const p = planDeckTuning({ goal: TUNE_GOALS.UP, current: 2, target: 3, rows: [row('Weak Draw', 'Draw', 20)], pools })
    expect(p.swaps[0].in.name).toBe('Rhystic Study')
  })

  describe('Raise bracket reaches the target', () => {
    const deck = () => Array.from({ length: 10 }, (_, i) => row(`Filler ${i}`, i % 2 ? 'Draw' : 'Ramp', 10 + i))
    const gcPool = () => ({
      Draw: [cand('Swords-grade Draw', 'Draw', 99), cand('Rhystic Study', 'Draw', 95, GC), cand('Necropotence', 'Draw', 70, GC)],
      Ramp: [cand('Arcane Signet', 'Ramp', 98), cand('Smothering Tithe', 'Ramp', 90, GC), cand('Mana Vault', 'Ramp', 80, PFM),
        cand('Chrome Mox', 'Ramp', 75, PFM), cand('Mox Diamond', 'Ramp', 72, PFM), cand('Mox Opal', 'Ramp', 71, PFM),
        cand('Jeska Will', 'Ramp', 66, GC), cand('Extra GC A', 'Ramp', 60, GC), cand('Extra GC B', 'Ramp', 59, GC)],
    })
    const after = p => bracketOf(tuneTotals([...deck().filter(r => !p.swaps.some(s => s.id === r.id)), ...p.swaps.map(s => ({ name: s.in.name, facts: s.in.facts }))]))

    it('B2 → B3 adds the strongest Game Changer first, in place of the weakest same-role card', () => {
      const p = planDeckTuning({ goal: TUNE_GOALS.UP, current: 2, target: 3, rows: deck(), pools: gcPool() })
      expect(p.swaps[0]).toMatchObject({ out: { name: 'Filler 1' }, in: { name: 'Rhystic Study' }, reason: 'Reach Bracket 3' })
      expect(p.swaps.filter(s => s.in.facts?.pfm)).toHaveLength(0)
      expect(after(p)).toBe(3)
    })

    it('B2 → B4 takes the shorter route: one Permanent Fast Mana rather than four Game Changers', () => {
      const p = planDeckTuning({ goal: TUNE_GOALS.UP, current: 2, target: 4, rows: deck(), pools: gcPool() })
      expect(p.swaps.filter(s => s.reason === 'Reach Bracket 4').map(s => s.in.name)).toEqual(['Mana Vault'])
      expect(after(p)).toBe(4)
    })

    it('B2 → B4 without fast mana uses four Game Changers, even past the batch size', () => {
      const pools = gcPool()
      pools.Ramp = pools.Ramp.filter(c => !c.facts.pfm)
      const p = planDeckTuning({ goal: TUNE_GOALS.UP, current: 2, target: 4, rows: deck(), pools, limit: 3 })
      expect(p.swaps.filter(s => s.in.facts?.gc)).toHaveLength(4)
      expect(after(p)).toBe(4)
    })

    it('B2 → B5 reaches seven Game Changers or four fast mana, whichever is fewer swaps', () => {
      const p = planDeckTuning({ goal: TUNE_GOALS.UP, current: 2, target: 5, rows: deck(), pools: gcPool() })
      expect(p.swaps.filter(s => s.reason === 'Reach Bracket 5').map(s => s.in.name))
        .toEqual(['Mana Vault', 'Chrome Mox', 'Mox Diamond', 'Mox Opal'])
      expect(after(p)).toBe(5)
    })

    it('never adds land destruction or extra turns to climb', () => {
      const pools = { Ramp: [cand('Armageddon', 'Ramp', 99, MLD)], Draw: [cand('Time Warp', 'Draw', 99, TURN)] }
      const p = planDeckTuning({ goal: TUNE_GOALS.UP, current: 2, target: 5, rows: deck(), pools })
      expect(p.swaps.some(s => s.reason === 'Reach Bracket 5')).toBe(false)
      expect(p.message).toMatch(/Not enough Game Changers/)
    })

    it('says so when the spending limit holds the Game Changers back', () => {
      const p = planDeckTuning({
        goal: TUNE_GOALS.UP, current: 2, target: 3, rows: deck(),
        pools: { Draw: [cand('Rhystic Study', 'Draw', 95, GC, { owned: false })] }, spendLimit: 5, priceOf: () => 30,
      })
      expect(p.swaps).toHaveLength(0)
      expect(p.message).toMatch(/spending limit/)
    })

    it('keeps budget back for the rest of the route instead of spending it on one card', () => {
      const pools = { Ramp: [cand('Dear GC', 'Ramp', 99, GC, { owned: false }),
        ...['A', 'B', 'C', 'D'].map((x, i) => cand(`Cheap GC ${x}`, 'Ramp', 80 - i, GC, { owned: false }))] }
      const p = planDeckTuning({
        goal: TUNE_GOALS.UP, current: 2, target: 4, rows: deck(), pools, spendLimit: 10,
        priceOf: c => (c.name === 'Dear GC' ? 10 : 2),
      })
      expect(p.swaps.filter(s => s.reason === 'Reach Bracket 4').map(s => s.in.name))
        .toEqual(['Cheap GC A', 'Cheap GC B', 'Cheap GC C', 'Cheap GC D'])
      expect(p.spent).toBe(8)
      expect(after(p)).toBe(4)
    })

    it('still takes the strongest card when the budget covers the whole route', () => {
      const pools = { Ramp: [cand('Dear GC', 'Ramp', 99, GC, { owned: false }),
        ...['A', 'B', 'C', 'D'].map((x, i) => cand(`Cheap GC ${x}`, 'Ramp', 80 - i, GC, { owned: false }))] }
      const p = planDeckTuning({
        goal: TUNE_GOALS.UP, current: 2, target: 4, rows: deck(), pools, spendLimit: 16,
        priceOf: c => (c.name === 'Dear GC' ? 10 : 2),
      })
      expect(p.swaps.filter(s => s.reason === 'Reach Bracket 4').map(s => s.in.name))
        .toEqual(['Dear GC', 'Cheap GC A', 'Cheap GC B', 'Cheap GC C'])
    })

    it('the upgrade pass keeps a Game Changer the deck already had when the route counts on it', () => {
      const rows = [...deck(), row('Old GC', 'Ramp', 5, GC)]
      const pools = { Ramp: [cand('Arcane Signet', 'Ramp', 99), cand('GC A', 'Ramp', 90, GC), cand('GC B', 'Ramp', 85, GC), cand('GC C', 'Ramp', 80, GC)] }
      const p = planDeckTuning({ goal: TUNE_GOALS.UP, current: 3, target: 4, rows, pools })
      expect(p.swaps.some(s => s.out.name === 'Old GC')).toBe(false)
      const left = [...rows.filter(r => !p.swaps.some(s => s.id === r.id)), ...p.swaps.map(s => ({ name: s.in.name, facts: s.in.facts }))]
      expect(bracketOf(tuneTotals(left))).toBe(4)
    })

    it('an upgrade never swaps out the card that holds the deck in its bracket', () => {
      const rows = [row('Mana Vault', 'Ramp', 40, PFM), row('Weak Ramp', 'Ramp', 30)]
      const pools = { Ramp: [cand('Mind Stone', 'Ramp', 90), cand('Fellwar Stone', 'Ramp', 85)] }
      const p = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 4, rows, pools })
      expect(p.swaps.map(s => s.out.name)).toEqual(['Weak Ramp'])
      const swapGc = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 4, rows: [rows[0]], pools: { Ramp: [cand('Chrome Mox', 'Ramp', 90, PFM)] } })
      expect(swapGc.swaps.map(s => `${s.out.name}>${s.in.name}`)).toEqual(['Mana Vault>Chrome Mox'])
    })

    it('a deck already at the target gets plain upgrades only', () => {
      const rows = [...deck(), row('Demonic Tutor', 'Draw', 96, GC)]
      const p = planDeckTuning({ goal: TUNE_GOALS.UP, current: 2, target: 3, rows, pools: gcPool() })
      expect(p.swaps.some(s => s.reason === 'Reach Bracket 3')).toBe(false)
    })

    it('more suggestions do not add a second set once the target is reached', () => {
      const args = { goal: TUNE_GOALS.UP, current: 2, target: 3, rows: deck(), pools: gcPool() }
      const p = planDeckTuning(args)
      const more = nextTuneSuggestions(args, { ...p, kept: new Set(), rejected: new Set() })
      expect(more.some(s => s.reason === 'Reach Bracket 3')).toBe(false)
    })
  })

  it('a focus role only takes swaps into that role, rebalancing from an over-full role', () => {
    const rows = [row('Weak Draw', 'Draw', 20), row('Extra Ramp', 'Ramp', 25), row('Ramp 2', 'Ramp', 90)]
    const pools = { Draw: [cand('Great Draw', 'Draw', 80)], Removal: [cand('Swords', 'Removal', 95)] }
    const p = planDeckTuning({
      goal: TUNE_GOALS.STRONGER, current: 3, focus: 'removal', rows, pools,
      roleTargets: new Map([['Ramp', 1], ['Draw', 1], ['Removal', 5]]),
    })
    expect(p.swaps.map(s => `${s.out.name}>${s.in.name}`)).toEqual(['Extra Ramp>Swords'])
  })

  it('a donor role one card over its target gives exactly one slot', () => {
    const rows = [row('Ramp A', 'Ramp', 20), row('Ramp B', 'Ramp', 22), row('Ramp C', 'Ramp', 24)]
    const pools = { Removal: [cand('Swords', 'Removal', 95), cand('Path', 'Removal', 94), cand('Beast Within', 'Removal', 90)] }
    const p = planDeckTuning({
      goal: TUNE_GOALS.STRONGER, current: 3, focus: 'removal', rows, pools,
      roleTargets: new Map([['Ramp', 2], ['Removal', 8]]),
    })
    expect(p.swaps).toHaveLength(1)
    expect(p.swaps[0].in.name).toBe('Swords')
  })

  it('fixing swaps basics for lands that make two of the deck’s colours', () => {
    const rows = [row('Island', 'Lands', null, NO, { qty: 10, hasData: false }), row('Swamp', 'Lands', null, NO, { qty: 10, hasData: false })]
    const pools = { Lands: [cand('Watery Grave', 'Lands', null, NO, { colors: ['U', 'B'], hasData: false }), cand('Mountain Thing', 'Lands', null, NO, { colors: ['R'] })] }
    const p = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 2, focus: 'lands', rows, pools, deckColors: ['U', 'B'] })
    expect(p.swaps.map(s => s.in.name)).toEqual(['Watery Grave'])
  })
})

describe('reviewing a tune', () => {
  const review = args => ({ ...planDeckTuning(args), kept: new Set(), rejected: new Set() })

  it.each(['stronger', 'up', 'softer', 'down'])('%s does not silently trade removal for unrelated synergy', goal => {
    const args = {
      goal, current: 3, target: goal === 'up' ? 4 : 2,
      rows: [row('Cyclonic Rift', 'Removal', 30, GC)],
      pools: { Synergy: [cand('Unrelated', 'Synergy', 80)] },
    }
    const p = review(args)
    expect(p.swaps).toHaveLength(0)
    expect(p.status).toBe(goal === 'down' ? 'blocked' : 'none')
  })

  it('keeps assistant locks when asking for more swaps', () => {
    const rows = [row('A', 'Draw', 10), row('Locked', 'Draw', 20)]
    const args = {
      goal: 'stronger', current: 3, rows, keepIds: new Set([rows[1].id]),
      pools: { Draw: [cand('X', 'Draw', 85), cand('Y', 'Draw', 80)] },
    }
    const plan = review(args)
    expect(plan.swaps.map(s => s.out.name)).toEqual(['A'])
    expect(nextTuneSuggestions(args, plan)).toEqual([])
  })

  it.each(['stronger', 'up'])('%s protects the pieces of longer combos too', goal => {
    const args = {
      goal, current: 3, target: 4, rows: [row('Combo piece', 'Draw', 10)],
      comboPieceNames: new Set(['combo piece']),
      pools: { Draw: [cand('X', 'Draw', 85)] },
    }
    expect(review(args).swaps).toHaveLength(0)
  })

  it('only offers unreviewed copies of a basic and gives each a distinct key', () => {
    const args = {
      goal: 'stronger', current: 2, focus: 'lands', deckColors: ['U', 'B'],
      rows: [row('Island', 'Lands', null, NO, { qty: 6 })],
      pools: { Lands: Array.from({ length: 8 }, (_, i) => cand(`Land ${i}`, 'Lands', null, NO, { colors: ['U', 'B'] })) },
    }
    const p = review(args)
    p.kept.add(p.swaps[0].key)
    const [alt] = nextTuneSuggestions(args, p, p.swaps[2])
    expect(alt.key).toBe(p.swaps[2].key)
    expect(alt.in.name).toBe('Land 5')
    p.rejected.add('land 2')
    p.swaps[2] = alt
    const more = nextTuneSuggestions(args, p)
    expect(more.map(s => s.in.name)).toEqual(['Land 6'])
    p.swaps.push(...more)
    expect(new Set(p.swaps.map(s => s.key)).size).toBe(6)
    expect(nextTuneSuggestions(args, p)).toEqual([])
    expect(applySwapsToRows(args.rows, p.swaps.filter(s => !p.kept.has(s.key)))[0].qty).toBe(1)
  })

  it('allows another batch to spend released budget but blocks undoing a keep over budget', () => {
    const args = {
      goal: 'stronger', current: 2, spendLimit: 5, priceOf: () => 4,
      rows: [row('A', 'Draw', 20), row('B', 'Draw', 30)],
      pools: { Draw: ['X', 'Y'].map(name => cand(name, 'Draw', 90, NO, { owned: false })) },
    }
    const p = review(args)
    expect(p.swaps).toHaveLength(1)
    expect(nextTuneSuggestions(args, p)).toEqual([])
    p.kept.add(p.swaps[0].key)
    const more = nextTuneSuggestions(args, p)
    expect(more.map(s => s.out.name)).toEqual(['B'])
    const all = [...p.swaps, ...more]
    expect(tuneSelectionProblem(args, all, p.kept)).toBeNull()
    expect(tuneSelectionProblem(args, all, new Set())).toMatch(/exceed your budget/)
  })

  it('rechecks bracket slots when keeping a Game Changer that made room for another', () => {
    const args = {
      goal: 'stronger', current: 3,
      rows: [row('Old GC', 'Ramp', 10, GC), row('B', 'Draw', 30), row('GC 2', 'Draw', 100, GC), row('GC 3', 'Draw', 100, GC)],
      // The ordinary draw spell qualifies the slot for the first ranking pass.
      // Once the ramp cut frees an allowance, the stronger Game Changer fits.
      pools: { Ramp: [cand('New ramp', 'Ramp', 80)], Draw: [cand('New GC', 'Draw', 80, GC), cand('Fair draw', 'Draw', 60)] },
    }
    const p = review(args)
    expect(p.swaps).toHaveLength(2)
    expect(tuneSelectionProblem(args, p.swaps, p.kept)).toBeNull()
    p.kept.add(p.swaps[0].key)
    expect(tuneSelectionProblem(args, p.swaps, p.kept)).toMatch(/New GC.*Bracket 3/)
  })

  it('does not cut the other half of a combo to extend a power-down review', () => {
    const args = {
      goal: 'softer', current: 4, pairs: [['A', 'B']],
      rows: [row('A', 'Synergy', 20), row('B', 'Synergy', 30)],
      pools: { Synergy: [cand('X', 'Synergy', 50), cand('Y', 'Synergy', 50)] },
    }
    const p = review(args)
    expect(nextTuneSuggestions(args, p)).toEqual([])
    p.kept.add(p.swaps[0].key)
    expect(nextTuneSuggestions(args, p)).toEqual([])
  })
})

describe('planDeckTuning — move down replacements', () => {
  it('prefers a plain card over a tutor or fast mana that ranks higher', () => {
    const rows = [row('Mana Vault', 'Ramp', 60, PFM)]
    const pools = { Ramp: [cand('Dark Ritual', 'Ramp', 95, NO, { fastMana: true }), cand('Fellwar Stone', 'Ramp', 80)] }
    const p = planDeckTuning({ goal: TUNE_GOALS.DOWN, current: 4, target: 3, rows, pools })
    expect(p.swaps.map(s => s.in.name)).toEqual(['Fellwar Stone'])
    const only = planDeckTuning({ goal: TUNE_GOALS.DOWN, current: 4, target: 3, rows, pools: { Ramp: [pools.Ramp[0]] } })
    expect(only.swaps.map(s => s.in.name)).toEqual(['Dark Ritual'])
  })
})

describe('planDeckTuning — spending limit', () => {
  const prices = new Map([['Pricey Draw', 30], ['Cheap Draw', 4], ['Cheap Ramp', 5], ['Unpriced Ramp', null]])
  const priceOf = c => prices.get(c.name)

  it('keeps the total of unowned incoming cards within the limit, owned cards free', () => {
    const rows = [row('Weak Draw', 'Draw', 20), row('Weak Ramp', 'Ramp', 30), row('Weak Draw 2', 'Draw', 22)]
    const pools = {
      Draw: [cand('Pricey Draw', 'Draw', 90, NO, { owned: false }), cand('Cheap Draw', 'Draw', 80, NO, { owned: false }), cand('Owned Draw', 'Draw', 70)],
      Ramp: [cand('Cheap Ramp', 'Ramp', 85, NO, { owned: false })],
    }
    const p = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 3, rows, pools, spendLimit: 8, priceOf })
    expect(p.swaps.map(s => s.in.name).sort()).toEqual(['Cheap Draw', 'Owned Draw'])
    expect(p.spent).toBe(4)
    expect(p.overBudget).toBe(true)
  })

  it('a zero limit takes only owned cards, and refuses unpriced ones', () => {
    const rows = [row('Weak Ramp', 'Ramp', 30)]
    const pools = { Ramp: [cand('Unpriced Ramp', 'Ramp', 90, NO, { owned: false }), cand('Cheap Ramp', 'Ramp', 85, NO, { owned: false })] }
    const p = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 3, rows, pools, spendLimit: 0, priceOf })
    expect(p.status).toBe('none')
    expect(p.message).toMatch(/spending limit/)
    const open = planDeckTuning({ goal: TUNE_GOALS.STRONGER, current: 3, rows, pools, priceOf })
    expect(open.swaps[0].in.name).toBe('Unpriced Ramp')
  })

  it('a move down falls back to a free basic when the replacement is over the limit', () => {
    const rows = [row('Ancient Tomb', 'Lands', null, PFM, { hasData: false })]
    const pools = { Lands: [cand('Pricey Land', 'Lands', null, NO, { owned: false })] }
    const p = planDeckTuning({ goal: TUNE_GOALS.DOWN, current: 4, target: 3, rows, pools, fillerBasic: 'Wastes', spendLimit: 0, priceOf: () => 12 })
    expect(p.swaps.map(s => s.in.name)).toEqual(['Wastes'])
    expect(p.spent).toBe(0)
  })
})

describe('planDeckTuning — softer', () => {
  it('swaps an extra turn that is one of the last win conditions for a plain win condition', () => {
    const W = 'Game Plan / Win Cons'
    const rows = [row('Time Stretch', W, 70, MULTI), row('Finisher', W, 50), row('Sol Ring', 'Ramp', 95, NO, { fastMana: true })]
    const pools = { [W]: [cand('Blood Artist', W, 60)], Ramp: [cand('Arcane Signet', 'Ramp', 85)] }
    const p = planDeckTuning({ goal: TUNE_GOALS.SOFTER, current: 4, rows, pools })
    expect(p.swaps.map(s => `${s.out.name}>${s.in.name}`)).toEqual(['Time Stretch>Blood Artist', 'Sol Ring>Arcane Signet'])
  })

  it('replaces explosive cards with plain ones, combo pieces first, one per pair', () => {
    const rows = [
      row('Demonic Tutor', 'Synergy', 90, GC, { tutor: true }),
      row('Isochron Scepter', 'Synergy', 60),
      row('Dramatic Reversal', 'Synergy', 55),
      row('Sol Ring', 'Ramp', 95, NO, { fastMana: true }),
    ]
    const pools = {
      Synergy: [cand('Enlightened Tutor', 'Synergy', 80, NO, { tutor: true }), cand('Plain A', 'Synergy', 40), cand('Plain B', 'Synergy', 38)],
      Ramp: [cand('Arcane Signet', 'Ramp', 85)],
    }
    const p = planDeckTuning({ goal: TUNE_GOALS.SOFTER, current: 4, rows, pools, pairs: [['Isochron Scepter', 'Dramatic Reversal']] })
    const out = p.swaps.map(s => s.out.name)
    expect(out[0]).toBe('Dramatic Reversal') // the weaker piece breaks the pair
    expect(out).not.toContain('Isochron Scepter')
    expect(out).toEqual(['Dramatic Reversal', 'Demonic Tutor', 'Sol Ring'])
    expect(p.swaps.map(s => s.in.name)).not.toContain('Enlightened Tutor')
  })

  it('never cuts a kept card or the commander', () => {
    const keep = row('Demonic Tutor', 'Synergy', 90, GC, { tutor: true })
    const p = planDeckTuning({ goal: TUNE_GOALS.SOFTER, current: 4, rows: [keep], pools: { Synergy: [cand('Plain', 'Synergy', 40)] }, keepIds: new Set([keep.id]) })
    expect(p.status).toBe('none')
  })
})

describe('applySwapsToRows / proposedBracketInput', () => {
  it('decrements a multi-copy row and drops a row at zero', () => {
    const src = [{ id: 'a', name: 'Island', qty: 3 }, { id: 'b', name: 'Mana Crypt', qty: 1 }]
    const swaps = [{ id: 'a', in: { name: 'Watery Grave' } }, { id: 'b', in: { name: 'Mind Stone' } }]
    expect(applySwapsToRows(src, swaps)).toEqual([{ id: 'a', name: 'Island', qty: 2 }])
  })

  it('drops combos with a cut piece and adds incoming cards to the analyzer input', () => {
    const cards = [{ id: 'x', name: "Thassa's Oracle", qty: 1 }, { id: 'y', name: 'Demonic Consultation', qty: 1 }]
    const swaps = [{ id: 'y', in: { name: 'Night’s Whisper', cand: { cmc: 2 } } }]
    const r = proposedBracketInput({ cards, swaps, comboCardLists: [["Thassa's Oracle", 'Demonic Consultation']], oracleOf: () => 'Draw two cards.' })
    expect(r.comboCardLists).toEqual([])
    expect(r.cards.map(c => c.name)).toEqual(["Thassa's Oracle", 'Night’s Whisper'])
  })
})

describe('planCopyRows', () => {
  it('adds an incoming basic to the existing main-board row and resolves the rest', () => {
    const src = [
      { id: 'a', name: 'Plains', qty: 10, board: 'main' },
      { id: 'b', name: 'Armageddon', qty: 1, board: 'main' },
      { id: 'c', name: 'Ancient Tomb', qty: 1, board: 'main' },
    ]
    const swaps = [{ id: 'b', in: { name: 'Plains' } }, { id: 'c', in: { name: 'Caves of Koilos' } }]
    const { kept, incomingNames } = planCopyRows(src, swaps)
    expect(kept).toEqual([{ id: 'a', name: 'Plains', qty: 11, board: 'main' }])
    expect(incomingNames).toEqual(['Caves of Koilos'])
    expect(src[0].qty).toBe(10) // source rows untouched
  })

  it('combines repeated incoming copies of a basic the source deck lacks into one entry', () => {
    const src = [
      { id: 'b', name: 'Armageddon', qty: 1, board: 'main' },
      { id: 'c', name: 'Ravages of War', qty: 1, board: 'main' },
      { id: 'd', name: 'Swamp', qty: 8, board: 'main' },
    ]
    const swaps = [{ id: 'b', in: { name: 'Plains' } }, { id: 'c', in: { name: 'Plains' } }]
    const { kept, incoming, incomingNames } = planCopyRows(src, swaps)
    expect(kept).toEqual([{ id: 'd', name: 'Swamp', qty: 8, board: 'main' }])
    expect(incoming).toEqual([{ name: 'Plains', qty: 2 }])
    expect(incomingNames).toEqual(['Plains'])
  })
})

describe('planApplyRows', () => {
  const rows = [
    { id: 'cmd', name: 'Cmd', qty: 1, is_commander: true, board: 'main', card_print_id: 'p0' },
    { id: 'a', name: 'Card A', qty: 1, board: 'main', card_print_id: 'pa' },
    { id: 'f', name: 'Forest', qty: 2, board: 'main', card_print_id: 'pf', foil: true },
    { id: 's', name: 'Forest', qty: 1, board: 'side', card_print_id: 'pf' },
  ]
  const sw = (id, name) => ({ id, out: { id }, in: { name } })

  it('cuts with expected quantities, tops up a surviving main-board basic, and lists new names once', () => {
    const plan = planApplyRows(rows, [sw('a', 'Forest'), sw('f', 'Card B'), sw('a', 'Card B')])
    expect(plan.cuts).toEqual([{ id: 'a', qty: 2, expected_qty: 1 }, { id: 'f', qty: 1, expected_qty: 2 }])
    expect(plan.increases).toEqual([{ card_print_id: 'pf', foil: true, qty: 1 }])
    expect(plan.incoming).toEqual([{ name: 'Card B', qty: 2 }])
    expect(plan.missing).toEqual([])
  })

  it('an incoming basic whose row is cut to zero becomes a new row; an unknown row is missing', () => {
    const plan = planApplyRows(rows, [sw('f', 'Forest'), sw('f', 'Forest'), sw('gone', 'Card C')])
    expect(plan.increases).toEqual([])
    expect(plan.incoming).toEqual([{ name: 'Forest', qty: 2 }, { name: 'Card C', qty: 1 }])
    expect(plan.missing).toEqual(['gone'])
  })

  it('summarises a tune in one line', () => {
    expect(tuneSummary({ goal: 'stronger', swaps: [1] })).toBe('Upgrade · 1 swap')
    expect(tuneSummary({ goal: 'up', target: 4, swaps: [1, 2] })).toBe('Raise bracket to 4 · 2 swaps')
  })
})
