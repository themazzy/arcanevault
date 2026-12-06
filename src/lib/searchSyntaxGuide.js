// Reference content for the search-syntax help (SearchSyntaxHelp.jsx).
//
// Mirrors Scryfall's syntax guide (https://scryfall.com/docs/syntax), grouped
// the same way. Each entry says where it works:
//
//   scryfall: true  — works in Card Lookup and the deck builder search, which
//                     send the query to Scryfall verbatim
//   local:    true  — also works in the owned-card filters (Collection,
//                     binders, decks, wishlists), evaluated by searchSyntax.js
//
// `local` must stay in step with what searchSyntax.js can actually answer —
// searchSyntaxGuide.test.js checks every local example parses with nothing
// ignored, so a keyword can't be advertised here without an evaluator.

export const SCRYFALL_SYNTAX_URL = 'https://scryfall.com/docs/syntax'

export const SYNTAX_BASICS = [
  { q: 't:goblin c:r', d: 'Spaces mean AND — red Goblins' },
  { q: 't:elf or t:goblin', d: 'or matches either side' },
  { q: 't:creature -t:legendary', d: 'A leading - excludes' },
  { q: 'c:r (t:instant or t:sorcery)', d: 'Parentheses group terms' },
  { q: 'o:"draw a card"', d: 'Quotes keep a phrase together' },
  { q: '!"Lightning Bolt"', d: '! matches an exact name' },
]

export const SYNTAX_OPERATORS = [
  { op: ':', d: 'has / contains (or "equals" for numbers)' },
  { op: '=', d: 'exactly' },
  { op: '!=', d: 'not equal' },
  { op: '>  >=', d: 'more than, at least' },
  { op: '<  <=', d: 'less than, at most' },
]

export const SYNTAX_SECTIONS = [
  {
    id: 'text',
    title: 'Name & rules text',
    entries: [
      { keys: ['name'], desc: 'Words in the card name. Plain words do this too.', local: true,
        examples: [{ q: 'name:dragon', d: 'Names containing "dragon"' }, { q: 'name:/^gob/', d: 'Regex: names starting with "gob"' }] },
      { keys: ['!'], desc: 'Exact card name (case-insensitive).', local: true,
        examples: [{ q: '!"Sol Ring"', d: 'Only Sol Ring' }] },
      { keys: ['o', 'oracle'], desc: 'Current Oracle rules text. ~ stands for the card\'s own name.', local: true,
        examples: [{ q: 'o:"draw a card"', d: 'Card draw' }, { q: 'o:"~ enters tapped"', d: 'Enters tapped' }] },
      { keys: ['fo', 'fulloracle'], desc: 'Full Oracle text, reminder text included.', local: true,
        examples: [{ q: 'fo:"double strike"', d: 'Mentions double strike anywhere' }] },
      { keys: ['kw', 'keyword'], desc: 'Has a keyword ability.', local: true,
        examples: [{ q: 'kw:flying', d: 'Flyers' }, { q: 'kw:cascade', d: 'Cascade cards' }] },
      { keys: ['ft', 'flavor'], desc: 'Flavor text.', local: false,
        examples: [{ q: 'ft:mishra', d: 'Flavor text mentions Mishra' }] },
    ],
  },
  {
    id: 'types',
    title: 'Types',
    entries: [
      { keys: ['t', 'type'], desc: 'Supertypes, card types and subtypes. Partial words work.', local: true,
        examples: [{ q: 't:legendary t:creature', d: 'Legendary creatures' }, { q: 't:equipment', d: 'Equipment' }, { q: 't:merfolk', d: 'Merfolk' }] },
    ],
  },
  {
    id: 'colors',
    title: 'Colors & identity',
    note: 'Use w u b r g, full names (blue), guild/shard/wedge names (azorius, esper, temur), c for colorless or m for multicolor. A number counts colors.',
    entries: [
      { keys: ['c', 'color'], desc: 'Card color. c: means "at least these colors".', local: true,
        examples: [{ q: 'c:rg', d: 'Red and green (maybe more)' }, { q: 'c=rg', d: 'Exactly red-green' }, { q: 'c:m', d: 'Multicolored' }, { q: 'c>=3', d: 'Three or more colors' }] },
      { keys: ['id', 'identity'], desc: 'Commander color identity. id: means "fits within".', local: true,
        examples: [{ q: 'id:esper', d: 'Playable in an Esper deck' }, { q: 'id:c t:artifact', d: 'Colorless artifacts' }, { q: 'id>=wub', d: 'Identity includes W, U and B' }] },
      { keys: ['has:indicator'], desc: 'Has a color indicator.', local: false,
        examples: [{ q: 'has:indicator', d: 'Cards with a color dot' }] },
    ],
  },
  {
    id: 'mana',
    title: 'Mana & stats',
    entries: [
      { keys: ['mv', 'cmc', 'manavalue'], desc: 'Mana value. Also mv:even / mv:odd.', local: true,
        examples: [{ q: 'mv<=2', d: 'Two or less' }, { q: 'mv=5 c:u', d: 'Blue five-drops' }, { q: 'mv:odd', d: 'Odd mana value' }] },
      { keys: ['m', 'mana'], desc: 'Symbols in the mana cost. {braces} or shorthand.', local: true,
        examples: [{ q: 'm:2WW', d: 'Costs include {2}{W}{W}' }, { q: 'm:{R/P}', d: 'Phyrexian red' }, { q: 'm>3WU', d: 'More than {3}{W}{U}' }] },
      { keys: ['pow', 'power'], desc: 'Power. Can compare to another stat.', local: true,
        examples: [{ q: 'pow>=5', d: 'Power 5 or more' }, { q: 'pow>tou', d: 'Power greater than toughness' }] },
      { keys: ['tou', 'toughness'], desc: 'Toughness.', local: true,
        examples: [{ q: 'tou<=1', d: 'Toughness 1 or less' }] },
      { keys: ['pt', 'powtou'], desc: 'Power plus toughness.', local: true,
        examples: [{ q: 'pt>=10', d: 'Total stats 10+' }] },
      { keys: ['loy', 'loyalty'], desc: 'Starting loyalty.', local: false,
        examples: [{ q: 'loy>=5', d: 'Loyalty 5 or more' }] },
      { keys: ['devotion'], desc: 'Devotion the card adds.', local: false,
        examples: [{ q: 'devotion:{u/b}{u/b}{u/b}', d: 'Three toward blue and black' }] },
      { keys: ['produces'], desc: 'Mana the card can produce.', local: true,
        examples: [{ q: 'produces:g', d: 'Makes green mana' }, { q: 'produces=wu t:land', d: 'Lands making exactly W and U' }] },
    ],
  },
  {
    id: 'rarity',
    title: 'Rarity, sets & printings',
    entries: [
      { keys: ['r', 'rarity'], desc: 'common, uncommon, rare, mythic, special, bonus (or c u r m).', local: true,
        examples: [{ q: 'r:mythic', d: 'Mythics' }, { q: 'r>=rare', d: 'Rare or better' }] },
      { keys: ['s', 'e', 'set', 'edition'], desc: 'Set code.', local: true,
        examples: [{ q: 's:mh3', d: 'Modern Horizons 3' }, { q: 'e:lea', d: 'Alpha' }] },
      { keys: ['cn', 'number'], desc: 'Collector number.', local: true,
        examples: [{ q: 's:dmu cn>250', d: 'Late collector numbers in DMU' }] },
      { keys: ['b', 'block'], desc: 'Any set in a block.', local: false,
        examples: [{ q: 'b:wwk', d: 'Zendikar block' }] },
      { keys: ['in'], desc: 'Ever printed in a set, game or language.', local: false,
        examples: [{ q: 'in:lea in:m15', d: 'In both Alpha and M15' }, { q: 'in:ru', d: 'Printed in Russian' }] },
      { keys: ['st'], desc: 'Set type: core, expansion, masters, commander, funny…', local: false,
        examples: [{ q: 'st:masters r:mythic', d: 'Masters-set mythics' }] },
      { keys: ['is:reprint', 'not:reprint'], desc: 'Reprints, or first printings only.', local: false,
        examples: [{ q: 'e:mh3 not:reprint', d: 'New cards in MH3' }] },
      { keys: ['prints', 'sets'], desc: 'Number of printings or sets.', local: false,
        examples: [{ q: 'prints=1 r:mythic', d: 'Mythics printed once' }] },
      { keys: ['new'], desc: 'new:art, new:artist, new:flavor, new:frame, new:rarity.', local: false,
        examples: [{ q: 'e:m10 new:art is:reprint', d: 'M10 reprints with new art' }] },
      { keys: ['year', 'date'], desc: 'Release year or date (yyyy-mm-dd).', local: false,
        examples: [{ q: 'year>=2023 t:legendary', d: 'Recent legends' }] },
      { keys: ['lang', 'language'], desc: 'Language code (en, de, ja…). In your collection, the copy you own.', local: true,
        examples: [{ q: 'lang:ja', d: 'Japanese' }] },
    ],
  },
  {
    id: 'formats',
    title: 'Formats & legality',
    note: 'Formats: standard, pioneer, modern, legacy, vintage, pauper, commander (edh), oathbreaker, brawl, historic, timeless, alchemy, penny, paupercommander, premodern, predh, oldschool…',
    entries: [
      { keys: ['f', 'format', 'legal'], desc: 'Legal in a format (restricted counts as legal).', local: true,
        examples: [{ q: 'f:modern', d: 'Modern-legal' }, { q: 'f:pauper t:creature', d: 'Pauper creatures' }] },
      { keys: ['banned'], desc: 'Banned in a format.', local: true,
        examples: [{ q: 'banned:commander', d: 'Banned in Commander' }] },
      { keys: ['restricted'], desc: 'Restricted in a format.', local: true,
        examples: [{ q: 'restricted:vintage', d: 'The Vintage restricted list' }] },
      { keys: ['is:commander'], desc: 'Can be your commander.', local: true,
        examples: [{ q: 'is:commander id:simic', d: 'Simic commanders' }] },
      { keys: ['is:gamechanger', 'is:reserved'], desc: 'Commander Game Changers; the Reserved List.', local: false,
        examples: [{ q: 'is:gamechanger', d: 'Game Changers' }, { q: 'is:reserved t:land', d: 'Reserved List lands' }] },
      { keys: ['is:partner', 'is:companion'], desc: 'Partner / companion cards.', local: false,
        examples: [{ q: 'is:partner c:r', d: 'Red partners' }] },
      { keys: ['edhrec'], desc: 'EDHREC rank (lower is more popular).', local: false,
        examples: [{ q: 'edhrec<100', d: 'Top 100 Commander staples' }] },
    ],
  },
  {
    id: 'prices',
    title: 'Prices',
    entries: [
      { keys: ['usd', 'eur', 'tix'], desc: 'Price in dollars, euros or MTGO tickets. In your collection, the foil price for foils.', local: true,
        examples: [{ q: 'eur<1 r:mythic', d: 'Mythics under €1' }, { q: 'usd>=20', d: '$20 and up' }] },
      { keys: ['cheapest'], desc: 'The cheapest printing of each card.', local: false,
        examples: [{ q: 'cheapest:eur !"Sol Ring"', d: 'Cheapest Sol Ring' }] },
    ],
  },
  {
    id: 'card',
    title: 'Card kinds (is:)',
    note: 'not:X is the same as -is:X.',
    entries: [
      { keys: ['is:permanent', 'is:spell'], desc: 'Permanents; nonland cards.', local: true,
        examples: [{ q: 'is:permanent mv<=2', d: 'Cheap permanents' }] },
      { keys: ['is:historic'], desc: 'Legendary, artifact or Saga.', local: true,
        examples: [{ q: 'is:historic c:w', d: 'White historic cards' }] },
      { keys: ['is:vanilla', 'is:frenchvanilla'], desc: 'No rules text; only keywords.', local: false,
        examples: [{ q: 'is:frenchvanilla mv=2', d: 'Keyword-only two-drops' }] },
      { keys: ['is:dfc', 'is:split'], desc: 'Double-faced; split cards.', local: true,
        examples: [{ q: 'is:dfc t:creature', d: 'Double-faced creatures' }] },
      { keys: ['is:mdfc', 'is:transform', 'is:meld', 'is:flip'], desc: 'Specific multi-face layouts.', local: false,
        examples: [{ q: 'is:mdfc t:land', d: 'MDFC lands' }] },
      { keys: ['is:hybrid', 'is:phyrexian'], desc: 'Hybrid or Phyrexian mana in the cost.', local: true,
        examples: [{ q: 'is:hybrid c:wu', d: 'Azorius hybrid cards' }] },
      { keys: ['is:modal', 'is:party', 'is:outlaw', 'is:bear', 'is:manland'], desc: 'Modal spells, party, outlaws, 2/2s for 2, creature lands.', local: false,
        examples: [{ q: 'is:modal c:b', d: 'Black modal spells' }] },
      { keys: ['is:fetchland', 'is:shockland', 'is:dual', 'is:triome'], desc: 'Land cycles — also checkland, fastland, painland, pathway, scryland, bounceland…', local: false,
        examples: [{ q: 'is:shockland', d: 'The ten shocklands' }, { q: 'is:fetchland', d: 'Fetchlands' }] },
      { keys: ['is:funny'], desc: 'Un-cards and holiday cards.', local: false,
        examples: [{ q: 'is:funny t:creature', d: 'Silly creatures' }] },
    ],
  },
  {
    id: 'look',
    title: 'Printing & look',
    entries: [
      { keys: ['is:foil', 'is:nonfoil'], desc: 'Available finishes. In your collection, whether your copy is foil.', local: true,
        examples: [{ q: 'is:foil r:mythic', d: 'Foil mythics' }] },
      { keys: ['is:etched', 'is:glossy'], desc: 'Etched or glossy foil finishes.', local: false,
        examples: [{ q: 'is:etched t:legendary', d: 'Etched legends' }] },
      { keys: ['a', 'artist'], desc: 'Artist name.', local: true,
        examples: [{ q: 'a:"john avon"', d: 'John Avon' }] },
      { keys: ['border'], desc: 'black, white, silver, borderless.', local: false,
        examples: [{ q: 'border:borderless r:mythic', d: 'Borderless mythics' }] },
      { keys: ['frame'], desc: '1993, 1997, 2003, 2015, future, or a frame effect.', local: false,
        examples: [{ q: 'frame:1997 t:land', d: 'Old-frame lands' }] },
      { keys: ['is:full', 'is:promo', 'is:showcase'], desc: 'Full art; promos; showcase frames.', local: false,
        examples: [{ q: 'is:full t:basic', d: 'Full-art basics' }] },
      { keys: ['wm', 'watermark'], desc: 'Watermark.', local: false,
        examples: [{ q: 'wm:orzhov', d: 'Orzhov watermark' }] },
      { keys: ['art', 'atag'], desc: 'Scryfall Tagger art tags.', local: false,
        examples: [{ q: 'art:squirrel', d: 'Squirrels in the art' }] },
      { keys: ['otag', 'function'], desc: 'Scryfall Tagger function tags.', local: false,
        examples: [{ q: 'otag:ramp id:g', d: 'Green ramp' }, { q: 'otag:removal c:b', d: 'Black removal' }] },
      { keys: ['game'], desc: 'paper, mtgo or arena.', local: false,
        examples: [{ q: 'game:arena -game:paper', d: 'Arena-only cards' }] },
    ],
  },
  {
    id: 'display',
    title: 'Sorting & display',
    entries: [
      { keys: ['order', 'direction'], desc: 'Sort: name, cmc, power, usd, eur, rarity, released, edhrec…', local: false,
        examples: [{ q: 'f:modern order:eur direction:desc', d: 'Priciest Modern cards first' }] },
      { keys: ['unique'], desc: 'cards (default), prints or art.', local: false,
        examples: [{ q: '!"Lightning Bolt" unique:prints', d: 'Every Bolt printing' }] },
      { keys: ['prefer'], desc: 'Which printing to show: oldest, newest, usd-low, promo…', local: false,
        examples: [{ q: 't:dragon prefer:oldest', d: 'Each dragon\'s first printing' }] },
      { keys: ['include:extras'], desc: 'Also show tokens, schemes, planes and other extras.', local: false,
        examples: [{ q: 't:plane include:extras', d: 'Planechase planes' }] },
    ],
  },
  {
    id: 'collection',
    title: 'Your copies',
    collectionOnly: true,
    entries: [
      { keys: ['qty', 'quantity'], desc: 'How many copies you own of that version.', local: true, scryfall: false,
        examples: [{ q: 'qty>=4', d: 'Playsets' }, { q: 'qty>1 r:rare', d: 'Duplicate rares' }] },
      { keys: ['cond', 'condition'], desc: 'nm, lp, mp, hp or dmg.', local: true, scryfall: false,
        examples: [{ q: 'cond:nm r:mythic', d: 'Near-mint mythics' }, { q: '-cond:nm', d: 'Anything played' }] },
      { keys: ['is:altered', 'is:misprint'], desc: 'Copies you marked altered or misprinted.', local: true, scryfall: false,
        examples: [{ q: 'is:altered', d: 'Altered copies' }] },
    ],
  },
]

/**
 * Sections visible in a context. 'collection' shows only what the owned-card
 * filter can answer, plus the collection-only keywords; 'scryfall' shows the
 * full Scryfall reference.
 */
export function sectionsForContext(context) {
  const out = []
  for (const s of SYNTAX_SECTIONS) {
    if (context === 'collection') {
      const entries = s.entries.filter(e => e.local)
      if (entries.length) out.push({ ...s, entries })
    } else {
      if (s.collectionOnly) continue
      const entries = s.entries.filter(e => e.scryfall !== false)
      if (entries.length) out.push({ ...s, entries })
    }
  }
  return out
}

/** Case-insensitive filter over keys, descriptions and examples. */
export function filterSections(sections, term) {
  const t = String(term || '').trim().toLowerCase()
  if (!t) return sections
  const hit = e => e.keys.some(k => k.toLowerCase().includes(t))
    || e.desc.toLowerCase().includes(t)
    || e.examples.some(x => x.q.toLowerCase().includes(t) || x.d.toLowerCase().includes(t))
  const out = []
  for (const s of sections) {
    const entries = s.title.toLowerCase().includes(t) ? s.entries : s.entries.filter(hit)
    if (entries.length) out.push({ ...s, entries })
  }
  return out
}
