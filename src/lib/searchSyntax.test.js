import { describe, it, expect } from 'vitest'
import {
  hasSearchSyntax,
  hasOrOperator,
  isIncompleteSyntax,
  tokenize,
  parseSearchQuery,
  matchesSearch,
  parseColorValue,
  parseManaSymbols,
} from './searchSyntax'
import { applyFilterSort } from './filterCore'

const BOLT = {
  card: { name: 'Lightning Bolt', set_code: 'lea', collector_number: '161', foil: false, qty: 4, condition: 'near_mint', language: 'en' },
  sf: {
    name: 'Lightning Bolt', type_line: 'Instant', oracle_text: 'Lightning Bolt deals 3 damage to any target.',
    mana_cost: '{R}', cmc: 1, color_identity: ['R'], rarity: 'common', artist: 'Christopher Rush',
    legalities: { modern: 'legal', commander: 'legal', standard: 'not_legal', vintage: 'legal' },
    prices: { eur: '1.50', eur_foil: '5.00', usd: '2.00', usd_foil: '7.00', tix: '0.05' },
    keywords: [], produced_mana: null,
  },
}

const GOBLIN_KING = {
  card: { name: 'Goblin King', set_code: 'lea', collector_number: '158', foil: true, qty: 1, condition: 'lightly_played', language: 'de' },
  sf: {
    name: 'Goblin King', type_line: 'Creature — Goblin', oracle_text: 'Other Goblin creatures get +1/+1 and have mountainwalk.',
    mana_cost: '{1}{R}{R}', cmc: 3, color_identity: ['R'], rarity: 'rare', power: '2', toughness: '2',
    legalities: { modern: 'not_legal', commander: 'legal', vintage: 'legal' },
    prices: { eur: '40', eur_foil: null, usd: '50' },
    keywords: ['Mountainwalk'],
  },
}

const ATRAXA = {
  card: { name: "Atraxa, Praetors' Voice", set_code: 'c16', collector_number: '28', foil: false, qty: 1 },
  sf: {
    name: "Atraxa, Praetors' Voice", type_line: 'Legendary Creature — Phyrexian Angel Horror',
    oracle_text: 'Flying, vigilance, deathtouch, lifelink\nAt the beginning of your end step, proliferate.',
    mana_cost: '{G}{W}{U}{B}', cmc: 4, color_identity: ['G', 'W', 'U', 'B'], colors: ['G', 'W', 'U', 'B'],
    rarity: 'mythic', power: '4', toughness: '4',
    legalities: { commander: 'legal', modern: 'legal', legacy: 'legal' },
    keywords: ['Flying', 'Vigilance', 'Deathtouch', 'Lifelink', 'Proliferate'],
  },
}

const SOL_RING = {
  card: { name: 'Sol Ring', set_code: 'c21', collector_number: '263', foil: false, qty: 2 },
  sf: {
    name: 'Sol Ring', type_line: 'Artifact', oracle_text: '{T}: Add {C}{C}.', mana_cost: '{1}', cmc: 1,
    color_identity: [], rarity: 'uncommon', produced_mana: ['C'],
    legalities: { commander: 'legal', vintage: 'restricted', legacy: 'banned' },
  },
}

const DELVER = {
  card: { name: 'Delver of Secrets // Insectile Aberration', set_code: 'isd', collector_number: '51', foil: false, qty: 1 },
  sf: {
    name: 'Delver of Secrets // Insectile Aberration', type_line: 'Creature — Human Wizard // Creature — Human Insect',
    oracle_text: 'At the beginning of your upkeep, look at the top card of your library.',
    mana_cost: '{U}', cmc: 1, color_identity: ['U'], rarity: 'common', power: '1', toughness: '1',
    card_faces: [
      { name: 'Delver of Secrets', image_uris: { normal: 'x' } },
      { name: 'Insectile Aberration', image_uris: { normal: 'y' } },
    ],
  },
}

const ALL = [BOLT, GOBLIN_KING, ATRAXA, SOL_RING, DELVER]

function names(query) {
  const parsed = parseSearchQuery(query)
  return ALL.filter(ctx => matchesSearch(parsed, { ...ctx, qty: ctx.card.qty })).map(ctx => ctx.card.name)
}

describe('hasSearchSyntax', () => {
  it('detects keyword terms', () => {
    expect(hasSearchSyntax('t:creature')).toBe(true)
    expect(hasSearchSyntax('goblin c:r')).toBe(true)
    expect(hasSearchSyntax('mv>=3')).toBe(true)
    expect(hasSearchSyntax('-is:foil')).toBe(true)
    expect(hasSearchSyntax('(t:elf or t:goblin)')).toBe(true)
    expect(hasSearchSyntax('!"Lightning Bolt"')).toBe(true)
    expect(hasSearchSyntax('wm:orzhov')).toBe(true)
    expect(hasSearchSyntax('qty>1')).toBe(true)
  })

  it('leaves plain card names on the name-search path', () => {
    expect(hasSearchSyntax('Lightning Bolt')).toBe(false)
    expect(hasSearchSyntax('Circle of Protection: Red')).toBe(false)
    expect(hasSearchSyntax("Will-o'-the-Wisp")).toBe(false)
    expect(hasSearchSyntax('Fire // Ice')).toBe(false)
    expect(hasSearchSyntax('B.F.M. (Big Furry Monster)')).toBe(false)
    expect(hasSearchSyntax('')).toBe(false)
  })

  it('finds a standalone or', () => {
    expect(hasOrOperator('t:elf or t:goblin')).toBe(true)
    expect(hasOrOperator('t:sorcery')).toBe(false)
    expect(hasOrOperator('o:"draw or discard"')).toBe(true) // conservative: parenthesising is harmless
  })
})

describe('isIncompleteSyntax', () => {
  it('waits on a dangling operator or open quote', () => {
    expect(isIncompleteSyntax('t:')).toBe(true)
    expect(isIncompleteSyntax('c:r mv>=')).toBe(true)
    expect(isIncompleteSyntax('o:"draw a')).toBe(true)
    expect(isIncompleteSyntax('t:goblin')).toBe(false)
    expect(isIncompleteSyntax('o:"draw a card"')).toBe(false)
  })
})

describe('tokenize', () => {
  it('splits terms, words, groups and negation', () => {
    const t = tokenize('-t:land (c:r or c:g) o:"draw a card" bolt')
    expect(t.map(x => x.t)).toEqual(['-', 'term', '(', 'term', 'or', 'term', ')', 'term', 'word'])
    expect(t[1]).toMatchObject({ key: 't', op: ':', value: 'land' })
    expect(t[7]).toMatchObject({ key: 'o', value: 'draw a card' })
  })

  it('reads regex values and exact names', () => {
    const t = tokenize('name:/^gob/ !"Sol Ring"')
    expect(t[0]).toMatchObject({ t: 'term', regex: true, value: '^gob' })
    expect(t[1]).toMatchObject({ t: 'exact', value: 'Sol Ring' })
  })
})

describe('value parsers', () => {
  it('parses colours, nicknames and counts', () => {
    expect([...parseColorValue('rg').colors].sort()).toEqual(['G', 'R'])
    expect([...parseColorValue('esper').colors].sort()).toEqual(['B', 'U', 'W'])
    expect(parseColorValue('c')).toEqual({ colorless: true })
    expect(parseColorValue('m')).toEqual({ multi: true })
    expect(parseColorValue('2')).toEqual({ count: 2 })
    expect(parseColorValue('nonsense')).toBeNull()
  })

  it('parses mana in braces and shorthand', () => {
    expect(parseManaSymbols('{2}{W}{W}')).toEqual({ GENERIC: 2, W: 2 })
    expect(parseManaSymbols('2WW')).toEqual({ GENERIC: 2, W: 2 })
    expect(parseManaSymbols('{R/P}')).toEqual({ 'R/P': 1 })
  })
})

describe('local evaluation', () => {
  it('filters by type, oracle text and name words', () => {
    expect(names('t:creature')).toEqual(['Goblin King', "Atraxa, Praetors' Voice", 'Delver of Secrets // Insectile Aberration'])
    expect(names('o:"any target"')).toEqual(['Lightning Bolt'])
    expect(names('o:"~ deals 3"')).toEqual(['Lightning Bolt'])
    expect(names('goblin t:creature')).toEqual(['Goblin King'])
    expect(names('t:legendary t:creature')).toEqual(["Atraxa, Praetors' Voice"])
  })

  it('handles colour and identity semantics like Scryfall', () => {
    expect(names('c:r')).toEqual(['Lightning Bolt', 'Goblin King'])
    expect(names('c:c')).toEqual(['Sol Ring'])
    expect(names('c:m')).toEqual(["Atraxa, Praetors' Voice"])
    // id: means "fits within"
    expect(names('id:esper')).toEqual(['Sol Ring', 'Delver of Secrets // Insectile Aberration'])
    expect(names('id>=wub')).toEqual(["Atraxa, Praetors' Voice"])
    expect(names('id=r')).toEqual(['Lightning Bolt', 'Goblin King'])
    expect(names('c>=2')).toEqual(["Atraxa, Praetors' Voice"])
  })

  it('compares mana value, cost, power and toughness', () => {
    expect(names('mv>=3')).toEqual(['Goblin King', "Atraxa, Praetors' Voice"])
    expect(names('cmc=1')).toEqual(['Lightning Bolt', 'Sol Ring', 'Delver of Secrets // Insectile Aberration'])
    expect(names('mv:odd t:creature')).toEqual(['Goblin King', 'Delver of Secrets // Insectile Aberration'])
    expect(names('m:RR')).toEqual(['Goblin King'])
    expect(names('m:{R}')).toEqual(['Lightning Bolt', 'Goblin King'])
    expect(names('m=R')).toEqual(['Lightning Bolt'])
    expect(names('pow>=2')).toEqual(['Goblin King', "Atraxa, Praetors' Voice"])
    expect(names('pow=tou t:creature')).toHaveLength(3)
    expect(names('pt>=8')).toEqual(["Atraxa, Praetors' Voice"])
  })

  it('filters rarity with comparisons', () => {
    expect(names('r:mythic')).toEqual(["Atraxa, Praetors' Voice"])
    expect(names('r>=rare')).toEqual(['Goblin King', "Atraxa, Praetors' Voice"])
    expect(names('r:c')).toEqual(['Lightning Bolt', 'Delver of Secrets // Insectile Aberration'])
  })

  it('filters set, collector number, format and legality', () => {
    expect(names('s:lea')).toEqual(['Lightning Bolt', 'Goblin King'])
    expect(names('e:lea cn>160')).toEqual(['Lightning Bolt'])
    expect(names('f:modern')).toEqual(['Lightning Bolt', "Atraxa, Praetors' Voice"])
    expect(names('f:edh t:artifact')).toEqual(['Sol Ring'])
    expect(names('banned:legacy')).toEqual(['Sol Ring'])
    expect(names('restricted:vintage')).toEqual(['Sol Ring'])
    expect(names('f:vintage t:artifact')).toEqual(['Sol Ring']) // restricted still counts as legal
  })

  it('filters keywords, produced mana and prices', () => {
    expect(names('kw:flying')).toEqual(["Atraxa, Praetors' Voice"])
    expect(names('produces:c')).toEqual(['Sol Ring'])
    expect(names('eur>10')).toEqual([]) // Goblin King is foil and has no foil price
    expect(names('usd>=2')).toEqual(['Lightning Bolt'])
  })

  it('handles is:/not: and collection-only keywords', () => {
    expect(names('is:foil')).toEqual(['Goblin King'])
    expect(names('not:foil t:creature')).toEqual(["Atraxa, Praetors' Voice", 'Delver of Secrets // Insectile Aberration'])
    expect(names('is:dfc')).toEqual(['Delver of Secrets // Insectile Aberration'])
    expect(names('is:commander')).toEqual(["Atraxa, Praetors' Voice"])
    expect(names('is:permanent -t:creature')).toEqual(['Sol Ring'])
    expect(names('qty>1')).toEqual(['Lightning Bolt', 'Sol Ring'])
    expect(names('cond:lp')).toEqual(['Goblin King'])
    expect(names('lang:de')).toEqual(['Goblin King'])
  })

  it('supports negation, OR, grouping and exact names', () => {
    expect(names('-t:creature')).toEqual(['Lightning Bolt', 'Sol Ring'])
    expect(names('t:artifact or t:instant')).toEqual(['Lightning Bolt', 'Sol Ring'])
    expect(names('c:r (t:instant or pow>1)')).toEqual(['Lightning Bolt', 'Goblin King'])
    expect(names('-(t:creature or t:instant)')).toEqual(['Sol Ring'])
    expect(names('!"sol ring"')).toEqual(['Sol Ring'])
    expect(names('!"Insectile Aberration"')).toEqual(['Delver of Secrets // Insectile Aberration'])
    expect(names('name:/^gob/')).toEqual(['Goblin King'])
    // AND binds tighter than OR
    expect(names('t:instant c:r or t:artifact')).toEqual(['Lightning Bolt', 'Sol Ring'])
  })

  it('reports terms it cannot answer and drops them', () => {
    const parsed = parseSearchQuery('wm:orzhov t:artifact year>2000 is:reserved')
    expect(parsed.ignored).toEqual(['wm:orzhov', 'year>2000', 'is:reserved'])
    expect(names('wm:orzhov t:artifact')).toEqual(['Sol Ring'])
  })

  it('reports malformed values as errors', () => {
    expect(parseSearchQuery('mv>abc').errors).toEqual(['mv>abc'])
    expect(parseSearchQuery('c:purple').errors).toEqual(['c:purple'])
    expect(parseSearchQuery('name:/[/').errors).toEqual(['name:/[/'])
  })

  it('keeps every row for a query with nothing answerable', () => {
    expect(names('wm:orzhov')).toHaveLength(ALL.length)
    expect(names('t:')).toHaveLength(ALL.length)
  })
})

describe('applyFilterSort integration', () => {
  const cards = ALL.map((x, i) => ({ id: `c${i}`, ...x.card }))
  const sfMap = Object.fromEntries(ALL.map(x => [`${x.card.set_code}-${x.card.collector_number}`, x.sf]))

  it('routes syntax through the evaluator', () => {
    const r = applyFilterSort(cards, sfMap, { search: 't:creature c:r', sort: 'name' })
    expect(r.map(c => c.name)).toEqual(['Goblin King'])
  })

  it('keeps plain search matching name, set code and set name', () => {
    const r = applyFilterSort(cards, sfMap, { search: 'c21', sort: 'name' })
    expect(r.map(c => c.name)).toEqual(['Sol Ring'])
  })
})
