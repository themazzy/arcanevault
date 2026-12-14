import { describe, it, expect } from 'vitest'
import {
  BRACKET_RULES_ID,
  BRACKET_LIMITS,
  GAME_CHANGERS,
  GAME_CHANGER_NAMES,
  gameChangerCategory,
  isPermanentFastMana,
  bracketForGameChangerCounts,
} from './commanderBracketRules'

// Pins the published 14 December 2026 list. A future update must change
// membership here deliberately — one wrong substitution keeps every count.
describe('Game Changers list (2026-12-14)', () => {
  it('has the published size and category checksums', () => {
    expect(BRACKET_RULES_ID).toBe('wotc-2026-12-14')
    expect(GAME_CHANGER_NAMES).toHaveLength(59)
    const counts = {}
    for (const cat of Object.values(GAME_CHANGERS)) counts[cat] = (counts[cat] || 0) + 1
    expect(counts).toEqual({ disruption: 17, tutors: 15, resource: 11, pfm: 12, combo: 4 })
  })

  it('contains the ten December additions in their categories', () => {
    expect(GAME_CHANGERS).toMatchObject({
      Griselbrand: 'resource',
      'Sylvan Primordial': 'resource',
      'Mana Drain': 'resource',
      Entomb: 'tutors',
      'Demonic Consultation': 'tutors',
      'Tainted Pact': 'tutors',
      'Displacer Kitten': 'combo',
      'Mox Opal': 'pfm',
      'Mox Amber': 'pfm',
      'Gemstone Caverns': 'pfm',
    })
  })

  it('no longer contains the four December removals', () => {
    for (const name of ['Biorhythm', 'Coalition Victory', 'Consecrated Sphinx', 'Panoptic Mirror']) {
      expect(gameChangerCategory(name)).toBeNull()
    }
  })

  it('pins the twelve Permanent Fast Mana cards exactly', () => {
    const pfm = GAME_CHANGER_NAMES.filter(isPermanentFastMana).sort()
    expect(pfm).toEqual([
      'Ancient Tomb', 'Chrome Mox', "Gaea's Cradle", 'Gemstone Caverns', 'Grim Monolith',
      "Lion's Eye Diamond", 'Mana Vault', "Mishra's Workshop", 'Mox Amber', 'Mox Diamond',
      'Mox Opal', "Serra's Sanctum",
    ])
    // Not on the list: no allowance spent.
    expect(isPermanentFastMana('Sol Ring')).toBe(false)
    expect(isPermanentFastMana('Lotus Petal')).toBe(false)
  })

  it('matches front faces, case and curly apostrophes, never substrings', () => {
    expect(gameChangerCategory("tergrid, god of fright // tergrid's lantern")).toBe('disruption')
    expect(gameChangerCategory('Thassa’s Oracle')).toBe('combo')
    expect(gameChangerCategory('Tomb')).toBeNull()
    expect(gameChangerCategory('')).toBeNull()
  })
})

describe('bracketForGameChangerCounts', () => {
  it('applies both caps', () => {
    expect(BRACKET_LIMITS[3]).toMatchObject({ gc: 3, pfm: 0 })
    expect(BRACKET_LIMITS[4]).toMatchObject({ gc: 6, pfm: 3 })
    expect(bracketForGameChangerCounts(0, 0)).toBe(1)
    expect(bracketForGameChangerCounts(3, 0)).toBe(3)
    expect(bracketForGameChangerCounts(1, 1)).toBe(4)
    expect(bracketForGameChangerCounts(6, 3)).toBe(4)
    expect(bracketForGameChangerCounts(7, 0)).toBe(5)
    expect(bracketForGameChangerCounts(4, 4)).toBe(5)
  })
})
