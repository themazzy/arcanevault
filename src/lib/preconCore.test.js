import { describe, expect, it } from 'vitest'
import {
  selectCommanderDecks, planDeckNames, buildDeckLines, skippedBoards,
  releaseTimestamp, isReleased, buildPreconMeta, preconFileOf, PRECON_TAG,
} from '../../scripts/lib/precon-core.mjs'

const card = (scryfallId, count = 1, extra = {}) => ({ name: `Card ${scryfallId}`, count, identifiers: { scryfallId }, ...extra })

describe('selectCommanderDecks', () => {
  it('keeps only Commander precons, oldest first', () => {
    const decks = selectCommanderDecks([
      { type: 'Commander Deck', name: 'B', fileName: 'B_X', releaseDate: '2020-01-01' },
      { type: 'Jumpstart', name: 'J', fileName: 'J_X', releaseDate: '2019-01-01' },
      { type: 'Commander Deck', name: 'A', fileName: 'A_X', releaseDate: '2011-06-17' },
    ])
    expect(decks.map(d => d.fileName)).toEqual(['A_X', 'B_X'])
  })
})

describe('planDeckNames', () => {
  it('lets the first release keep the name and suffixes reissues with their set', () => {
    const names = planDeckNames([
      { name: 'Heavenly Inferno', fileName: 'HeavenlyInferno_CMD', code: 'CMD' },
      { name: 'Heavenly Inferno', fileName: 'HeavenlyInferno_CMA', code: 'CMA' },
      { name: 'Forces of the Imperium', fileName: 'Forces_40K', code: '40K' },
    ], { CMA: 'Commander Anthology' })
    expect(names.get('HeavenlyInferno_CMD')).toBe('Heavenly Inferno')
    expect(names.get('HeavenlyInferno_CMA')).toBe('Heavenly Inferno (Commander Anthology)')
    expect(names.get('Forces_40K')).toBe('Forces of the Imperium')
  })

  it('never hands out the same name twice, case-insensitively', () => {
    const names = planDeckNames([
      { name: 'Deck', fileName: 'a', code: 'X' },
      { name: 'deck', fileName: 'b', code: 'X' },
      { name: 'Deck', fileName: 'c', code: 'X' },
    ])
    expect(new Set([...names.values()].map(n => n.toLowerCase())).size).toBe(3)
  })
})

describe('buildDeckLines', () => {
  it('keeps the exact printing and finish, marks the commander, and skips non-deck boards', () => {
    const lines = buildDeckLines({
      commander: [card('cmd', 1, { isFoil: true })],
      mainBoard: [card('a', 1), card('a', 1, { isFoil: true }), card('land', 10), card('land', 2), card('etched', 1, { isEtched: true })],
      tokens: [card('tok')],
      displayCommander: [card('cmd')],
      planes: [card('plane')],
    })
    const byKey = Object.fromEntries(lines.map(l => [`${l.scryfallId}${l.foil ? '*' : ''}`, l]))
    expect(byKey['cmd*']).toMatchObject({ isCommander: true, board: 'main', qty: 1 })
    expect(byKey.a.qty).toBe(1)
    expect(byKey['a*'].qty).toBe(1)
    expect(byKey.land.qty).toBe(12)
    expect(byKey['etched*'].foil).toBe(true)
    expect(lines.some(l => ['tok', 'plane'].includes(l.scryfallId))).toBe(false)
    expect(lines.reduce((s, l) => s + l.qty, 0)).toBe(16)
  })

  it('reports the add-on boards it does not store', () => {
    expect(skippedBoards({ planes: [card('p', 1), card('q', 1)], schemes: [] })).toEqual({ planes: 2 })
  })
})

describe('dates', () => {
  it('stores the release date as midnight UTC', () => {
    expect(releaseTimestamp('2011-06-17')).toBe('2011-06-17T00:00:00Z')
    expect(releaseTimestamp('soon')).toBeNull()
  })

  it('waits for a precon whose release date is still ahead', () => {
    expect(isReleased({ releaseDate: '2026-12-15' }, '2026-12-15')).toBe(true)
    expect(isReleased({ releaseDate: '2027-01-10' }, '2026-12-15')).toBe(false)
    expect(isReleased({}, '2026-12-15')).toBe(false)
  })
})

describe('buildPreconMeta', () => {
  const deck = { name: 'Forces of the Imperium', fileName: 'ForcesOfTheImperium_40K', code: '40K', releaseDate: '2022-10-07' }
  const cmd = { name: 'Inquisitor Greyfax', scryfall_id: 'g', color_identity: ['W', 'U', 'B'], image_uri: 'https://cards.scryfall.io/normal/front/g.jpg', art_crop_uri: 'https://cards.scryfall.io/art_crop/front/g.jpg' }

  it('is public, tagged, and records where it came from', () => {
    const meta = buildPreconMeta({ deck, setName: 'Warhammer 40,000 Commander', commanderPrints: [cmd] })
    expect(meta.is_public).toBe(true)
    expect(meta.format).toBe('commander')
    expect(meta.tags).toEqual([PRECON_TAG])
    expect(meta.precon).toEqual({ file: 'ForcesOfTheImperium_40K', code: '40K', released: '2022-10-07', source: 'mtgjson' })
    expect(meta.deckDescription).toContain('Warhammer 40,000 Commander')
  })

  it('writes the commander fields DeckBuilder reads, partners included', () => {
    const partner = { ...cmd, name: 'Partner', scryfall_id: 'p', art_crop_uri: null }
    const meta = buildPreconMeta({ deck, commanderPrints: [cmd, partner] })
    expect(meta.commanders.map(c => c.name)).toEqual(['Inquisitor Greyfax', 'Partner'])
    expect(meta.commanderName).toBe('Inquisitor Greyfax')
    expect(meta.commanderScryfallId).toBe('g')
    expect(meta.commanderColorIdentity).toEqual(['W', 'U', 'B'])
    expect(meta.coverArtUri).toBe(cmd.art_crop_uri)
  })

  it('round-trips through preconFileOf', () => {
    expect(preconFileOf(JSON.stringify(buildPreconMeta({ deck })))).toBe('ForcesOfTheImperium_40K')
    expect(preconFileOf('{"format":"commander"}')).toBeNull()
    expect(preconFileOf('not json')).toBeNull()
  })
})
