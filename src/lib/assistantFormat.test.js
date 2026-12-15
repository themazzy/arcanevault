import { describe, it, expect } from 'vitest'
import { assistantFormat, isLegalInAssistantFormat, scaleDeltas, ASSISTANT_FORMAT_IDS } from './assistantFormat'
import { analyzeBuildPlan, applyTemplateAdjustments, enrichPlanWithEdhrec, COMMANDER_TEMPLATE } from './deckBuildAssistant'
import { ROLE_LANDS, ROLE_SYNERGY } from './buildRoles'
import { FORMATS } from './deckMeta'

const fixedSum = template => Object.values(template)
  .filter(spec => spec && spec !== 'remainder')
  .reduce((n, spec) => n + spec.ideal, 0)

describe('assistantFormat', () => {
  it('matches the deck sizes the builder uses for every command-zone format', () => {
    for (const id of ASSISTANT_FORMAT_IDS) {
      const fmt = assistantFormat(id)
      expect(fmt.deckSize).toBe(FORMATS.find(f => f.id === id).deckSize)
    }
  })

  it('keeps Commander exactly as it was', () => {
    const fmt = assistantFormat('commander')
    expect(fmt.template).toBe(COMMANDER_TEMPLATE)
    expect(fmt.commandSlots).toBe(1)
    expect(fmt.requiresLegalityKey).toBe(false)
    expect(assistantFormat(undefined).id).toBe('commander')
  })

  it('gives no plan for an explicit format it does not know', () => {
    expect(assistantFormat('modern')).toBeNull()
  })

  it.each([
    ['oathbreaker', 2, 22],
    ['standardbrawl', 1, 24],
  ])('sizes %s to 60 cards with a non-negative synergy remainder', (id, slots, lands) => {
    const fmt = assistantFormat(id)
    expect(fmt.deckSize).toBe(60)
    expect(fmt.commandSlots).toBe(slots)
    expect(fmt.template[ROLE_LANDS].ideal).toBe(lands)
    expect(fmt.template[ROLE_SYNERGY]).toBe('remainder')
    const remainder = fmt.deckSize - fmt.commandSlots - fixedSum(fmt.template)
    expect(remainder).toBeGreaterThanOrEqual(0)
    for (const spec of Object.values(fmt.template)) {
      if (spec === 'remainder') continue
      expect(spec.min).toBeLessThanOrEqual(spec.ideal)
    }
  })

  it('scales Commander-sized template shifts and respects the format land floor', () => {
    const fmt = assistantFormat('oathbreaker')
    expect(scaleDeltas({ [ROLE_LANDS]: -2, Ramp: 3 }, fmt.ratio)).toEqual({ [ROLE_LANDS]: -1, Ramp: 2 })
    const shifted = applyTemplateAdjustments(fmt.template, { [ROLE_LANDS]: -10 }, { landFloor: fmt.landFloor })
    expect(shifted[ROLE_LANDS].ideal).toBe(fmt.landFloor)
  })

  it('needs the format key outside Commander, and treats a missing key as legal only in Commander', () => {
    const brawl = assistantFormat('brawl')
    const commander = assistantFormat('commander')
    expect(isLegalInAssistantFormat({ commander: 'legal' }, brawl)).toBe(false)
    expect(isLegalInAssistantFormat({ brawl: 'legal' }, brawl)).toBe(true)
    expect(isLegalInAssistantFormat({ brawl: 'not_legal' }, brawl)).toBe(false)
    expect(isLegalInAssistantFormat(undefined, commander)).toBe(true)
    expect(isLegalInAssistantFormat({ commander: 'banned' }, commander)).toBe(false)
  })
})

describe('analyzeBuildPlan with a format', () => {
  const owned = [
    { name: 'Sol Ring', scryfall_id: 's1', type_line: 'Artifact', color_identity: [] },
    { name: 'Opt', scryfall_id: 's2', type_line: 'Instant', color_identity: ['U'] },
    { name: 'Unknown Card', scryfall_id: 's3', type_line: 'Creature', color_identity: [] },
  ]
  const sfMap = {
    s1: { legalities: { commander: 'legal', brawl: 'not_legal' } },
    s2: { legalities: { commander: 'legal' } }, // no brawl key in the cache
  }
  const legalityByName = new Map([['opt', { brawl: 'legal' }]])
  const names = plan => plan.roles.flatMap(r => r.ownedCandidates.map(c => c.name)).sort()

  it('uses the format legality, fills gaps from the name lookup, and drops unknowns', () => {
    const fmt = assistantFormat('brawl')
    const plan = analyzeBuildPlan({
      commander: { name: 'X', color_identity: ['U'] },
      ownedCards: owned,
      sfMap,
      template: fmt.template,
      deckSize: fmt.deckSize,
      commandSlots: fmt.commandSlots,
      formatId: fmt.id,
      formatLabel: fmt.label,
      requireLegalityKey: true,
      legalityByName,
    })
    expect(names(plan)).toEqual(['Opt'])
    expect(plan.formatId).toBe('brawl')
  })

  it('still treats a missing key as legal in Commander', () => {
    const plan = analyzeBuildPlan({ commander: { name: 'X', color_identity: ['U'] }, ownedCards: owned, sfMap })
    expect(names(plan)).toEqual(['Opt', 'Sol Ring', 'Unknown Card'])
  })

  it('leaves the Oathbreaker command zone out of the role budget', () => {
    const fmt = assistantFormat('oathbreaker')
    const plan = analyzeBuildPlan({
      commander: { name: 'X', color_identity: ['U'] },
      template: fmt.template,
      deckSize: fmt.deckSize,
      commandSlots: fmt.commandSlots,
      formatId: fmt.id,
      requireLegalityKey: true,
    })
    const total = plan.roles.reduce((n, r) => n + r.target, 0)
    expect(total).toBe(58)
    expect(plan.commandSlots).toBe(2)
  })
})

describe('enrichPlanWithEdhrec format gate', () => {
  it('keeps only suggestions whose resolved legality allows the format', async () => {
    const fmt = assistantFormat('standardbrawl')
    const base = analyzeBuildPlan({ commander: { name: 'X', color_identity: ['U'] }, template: fmt.template, deckSize: 60 })
    const edhrec = { categories: [{ header: 'Instants', cards: [
      { name: 'Legal Spell', inclusion: 50, potentialDecks: 100 },
      { name: 'Old Spell', inclusion: 40, potentialDecks: 100 },
      { name: 'Unresolved Spell', inclusion: 30, potentialDecks: 100 },
    ] }] }
    const meta = async () => [
      { name: 'Legal Spell', type_line: 'Instant', legalities: { standardbrawl: 'legal' } },
      { name: 'Old Spell', type_line: 'Instant', legalities: { standardbrawl: 'not_legal' } },
    ]
    const plan = await enrichPlanWithEdhrec(base, async () => edhrec, meta, {
      isLegal: m => isLegalInAssistantFormat(m?.legalities, fmt),
    })
    const upgrades = plan.roles.flatMap(r => r.edhrecUpgrades.map(u => u.name))
    expect(upgrades).toEqual(['Legal Spell'])
  })
})
