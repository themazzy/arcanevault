// Scryfall-style search syntax: detection, parsing, and a local evaluator.
//
// Two very different consumers share this file:
//
//   1. Scryfall-backed searches (Home Card Lookup, DeckBuilder "Add cards").
//      They only need `hasSearchSyntax()` — a query with syntax in it is sent to
//      Scryfall's API verbatim, so every keyword Scryfall knows works there and
//      nothing here has to re-implement it.
//
//   2. Owned-card filters (Collection, binders, decks, wishlists) — these run in
//      the filter worker over rows the user already has, with no network, so
//      `parseSearchQuery()` + `matchesSearch()` evaluate the query locally.
//      Only the keywords our cached card metadata can answer are supported;
//      anything else is reported back as `ignored` (the UI shows it) and drops
//      out of the query, which is how Scryfall itself treats an unknown term.
//
// Pure and DOM-free: imported by src/lib/filterWorker.js via filterCore.

// ── Keyword tables ───────────────────────────────────────────────────────────

/** Alias → canonical field, for everything the local evaluator understands. */
const LOCAL_FIELDS = {
  name: 'name',
  o: 'oracle', oracle: 'oracle', fo: 'oracle', fulloracle: 'oracle',
  t: 'type', type: 'type',
  c: 'color', color: 'color', colors: 'color',
  id: 'identity', identity: 'identity', ci: 'identity',
  m: 'mana', mana: 'mana',
  mv: 'mv', cmc: 'mv', manavalue: 'mv',
  pow: 'power', power: 'power',
  tou: 'toughness', toughness: 'toughness',
  pt: 'pt', powtou: 'pt',
  r: 'rarity', rarity: 'rarity',
  s: 'set', e: 'set', set: 'set', edition: 'set',
  cn: 'number', number: 'number',
  a: 'artist', artist: 'artist',
  f: 'format', format: 'format', legal: 'format',
  banned: 'banned', restricted: 'restricted',
  kw: 'keyword', keyword: 'keyword',
  produces: 'produces',
  usd: 'usd', eur: 'eur', tix: 'tix',
  lang: 'lang', language: 'lang',
  is: 'is', not: 'not',
  // Collection-only: Scryfall has no notion of copies or condition.
  qty: 'qty', quantity: 'qty',
  cond: 'condition', condition: 'condition',
}

/**
 * Keywords Scryfall accepts that the owned-card filter cannot answer from its
 * cached metadata (no watermark, frame, flavor text, release year, tagger tags…).
 * Listed so `hasSearchSyntax` still recognises them — a query that uses only
 * these is still syntax and must not be name-searched.
 */
const REMOTE_ONLY_KEYWORDS = [
  'loy', 'loyalty', 'b', 'block', 'g', 'group', 'in', 'st', 'cube', 'ft', 'flavor',
  'wm', 'watermark', 'has', 'new', 'border', 'frame', 'stamp', 'game', 'year', 'date',
  'art', 'atag', 'arttag', 'function', 'otag', 'oracletag', 'prints', 'sets',
  'paperprints', 'papersets', 'artists', 'illustrations', 'edhrec', 'edhrecrank',
  'penny', 'devotion', 'cheapest', 'include', 'unique', 'display', 'order', 'prefer',
  'direction', 'dir', 'lore',
]

const KNOWN_KEYWORDS = new Set([...Object.keys(LOCAL_FIELDS), ...REMOTE_ONLY_KEYWORDS])

/** Keywords that exist only in the owned-card filter — never sent to Scryfall. */
export const COLLECTION_ONLY_KEYWORDS = new Set(['qty', 'quantity', 'cond', 'condition'])

// ── Detection ────────────────────────────────────────────────────────────────

// A known keyword immediately followed by an operator, at the start of the
// query or after whitespace / "(" / "-". Requiring a *known* keyword is what
// keeps card names with colons ("Circle of Protection: Red") on the plain
// name-search path.
const SYNTAX_TERM_RE = /(?:^|[\s(])-?([a-z]+)(?:!=|>=|<=|:|=|>|<)/gi

/**
 * True when the text uses Scryfall syntax rather than being a plain card name.
 * Plain names keep the existing name-search behaviour everywhere.
 */
export function hasSearchSyntax(text) {
  const q = String(text || '').trim()
  if (!q) return false
  if (q.startsWith('!')) return true
  SYNTAX_TERM_RE.lastIndex = 0
  let m
  while ((m = SYNTAX_TERM_RE.exec(q))) {
    if (KNOWN_KEYWORDS.has(m[1].toLowerCase())) return true
  }
  return false
}

/**
 * True while a syntax query is still being typed — it ends on a bare operator
 * ("t:", "mv>=") or inside an unclosed quote. Live searches wait rather than
 * send a term Scryfall would reject.
 */
export function isIncompleteSyntax(text) {
  const q = String(text || '').trimEnd()
  if (/(?:^|[\s(])-?[a-z]+(?:!=|>=|<=|:|=|>|<)$/i.test(q)) return true
  return ((q.match(/"/g) || []).length % 2) === 1
}

/** True when the query contains a top-level-ish `or` (used to parenthesise it before ANDing more terms). */
export function hasOrOperator(text) {
  return /(^|\s|\))or(\s|\(|$)/i.test(String(text || ''))
}

// ── Tokenizer ────────────────────────────────────────────────────────────────

function readValue(q, i) {
  if (q[i] === '"') {
    let j = i + 1
    let out = ''
    while (j < q.length && q[j] !== '"') {
      if (q[j] === '\\' && q[j + 1] === '"') { out += '"'; j += 2; continue }
      out += q[j++]
    }
    return { value: out, quoted: true, end: Math.min(j + 1, q.length) }
  }
  if (q[i] === '/') {
    let j = i + 1
    let out = ''
    while (j < q.length && q[j] !== '/') {
      if (q[j] === '\\' && q[j + 1] === '/') { out += '/'; j += 2; continue }
      out += q[j++]
    }
    return { value: out, regex: true, end: Math.min(j + 1, q.length) }
  }
  let j = i
  while (j < q.length && !/\s/.test(q[j]) && q[j] !== ')' && q[j] !== '(') j++
  return { value: q.slice(i, j), end: j }
}

export function tokenize(query) {
  const q = String(query || '')
  const tokens = []
  let i = 0
  while (i < q.length) {
    const ch = q[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '(' || ch === ')') { tokens.push({ t: ch }); i++; continue }
    if (ch === '-' && i + 1 < q.length && !/\s/.test(q[i + 1])) {
      tokens.push({ t: '-' }); i++; continue
    }
    if (ch === '!' && i + 1 < q.length && !/\s/.test(q[i + 1])) {
      const v = readValue(q, i + 1)
      tokens.push({ t: 'exact', value: v.value })
      i = v.end
      continue
    }
    const km = /^([a-zA-Z]+)(!=|>=|<=|:|=|>|<)/.exec(q.slice(i))
    if (km) {
      const v = readValue(q, i + km[0].length)
      tokens.push({
        t: 'term',
        key: km[1].toLowerCase(),
        op: km[2],
        value: v.value,
        regex: !!v.regex,
        raw: q.slice(i, v.end),
      })
      i = v.end
      continue
    }
    const v = readValue(q, i)
    if (!v.value && !v.quoted) { i = Math.max(v.end, i + 1); continue }
    const lower = v.value.toLowerCase()
    if (!v.quoted && lower === 'or') tokens.push({ t: 'or' })
    else if (!v.quoted && lower === 'and') { /* implicit — nothing to emit */ }
    else tokens.push({ t: 'word', value: v.value, quoted: !!v.quoted })
    i = v.end
  }
  return tokens
}

// ── Value helpers ────────────────────────────────────────────────────────────

const COLOR_LETTERS = ['W', 'U', 'B', 'R', 'G']

const COLOR_NAMES = {
  white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G',
  // Guilds
  azorius: 'WU', dimir: 'UB', rakdos: 'BR', gruul: 'RG', selesnya: 'GW',
  orzhov: 'WB', izzet: 'UR', golgari: 'BG', boros: 'RW', simic: 'GU',
  // Shards
  bant: 'GWU', esper: 'WUB', grixis: 'UBR', jund: 'BRG', naya: 'RGW',
  // Wedges
  abzan: 'WBG', jeskai: 'URW', sultai: 'BGU', mardu: 'RWB', temur: 'GUR',
  // Strixhaven colleges
  silverquill: 'WB', prismari: 'UR', witherbloom: 'BG', lorehold: 'RW', quandrix: 'GU',
  // Four-colour (named for the missing colour's opposite)
  chaos: 'UBRG', aggression: 'WBRG', altruism: 'WURG', growth: 'WUBG', artifice: 'WUBR',
  wubrg: 'WUBRG', rainbow: 'WUBRG',
}

/**
 * Parse a colour value: letters ("rg"), names ("gruul"), "c"/"colorless",
 * "m"/"multicolor", or a count ("2").
 */
export function parseColorValue(raw) {
  const v = String(raw || '').trim().toLowerCase()
  if (!v) return null
  if (/^\d+$/.test(v)) return { count: Number(v) }
  if (v === 'c' || v === 'colorless') return { colorless: true }
  if (v === 'm' || v === 'multicolor' || v === 'multicolour') return { multi: true }
  if (COLOR_NAMES[v]) return { colors: new Set(COLOR_NAMES[v].split('')) }
  if (/^[wubrgc]+$/.test(v)) {
    const set = new Set(v.toUpperCase().split('').filter(ch => COLOR_LETTERS.includes(ch)))
    return set.size ? { colors: set } : { colorless: true }
  }
  return null
}

function setCompare(cardSet, querySet, op) {
  const sup = [...querySet].every(x => cardSet.has(x))
  const sub = [...cardSet].every(x => querySet.has(x))
  const eq = sup && sub
  switch (op) {
    case '=': return eq
    case '!=': return !eq
    case '>=': return sup
    case '>': return sup && !eq
    case '<=': return sub
    case '<': return sub && !eq
    default: return false
  }
}

function numCompare(a, op, b) {
  if (a == null || b == null || Number.isNaN(a) || Number.isNaN(b)) return false
  switch (op) {
    case ':':
    case '=': return a === b
    case '!=': return a !== b
    case '>': return a > b
    case '>=': return a >= b
    case '<': return a < b
    case '<=': return a <= b
    default: return false
  }
}

/** Power/toughness strings like "*", "1+*", "2.5" → a comparable number. */
function statNumber(v) {
  if (v == null || v === '') return null
  const n = parseFloat(String(v).replace(/\*/g, '0'))
  return Number.isFinite(n) ? n : null
}

/** "{2}{W}{W}" or shorthand "2WW" / "{R/P}" → { GENERIC: n, W: 2, ... } */
export function parseManaSymbols(text) {
  const counts = {}
  const add = (sym, n = 1) => { counts[sym] = (counts[sym] || 0) + n }
  const s = String(text || '').toUpperCase()
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === '{') {
      const end = s.indexOf('}', i)
      const inner = (end === -1 ? s.slice(i + 1) : s.slice(i + 1, end)).replace(/\s/g, '')
      if (/^\d+$/.test(inner)) add('GENERIC', Number(inner))
      else if (inner) add(inner)
      i = end === -1 ? s.length : end + 1
      continue
    }
    if (/\d/.test(ch)) {
      let j = i
      while (j < s.length && /\d/.test(s[j])) j++
      add('GENERIC', Number(s.slice(i, j)))
      i = j
      continue
    }
    if (/[WUBRGCXYZS]/.test(ch)) add(ch)
    i++
  }
  return counts
}

function manaContains(big, small) {
  return Object.entries(small).every(([k, n]) => (big[k] || 0) >= n)
}

function manaCompare(cardCounts, queryCounts, op) {
  const sup = manaContains(cardCounts, queryCounts)
  const sub = manaContains(queryCounts, cardCounts)
  const eq = sup && sub
  switch (op) {
    case ':':
    case '>=': return sup
    case '=': return eq
    case '!=': return !eq
    case '>': return sup && !eq
    case '<=': return sub
    case '<': return sub && !eq
    default: return false
  }
}

const RARITY_RANK = { common: 0, uncommon: 1, rare: 2, mythic: 3, special: 4, bonus: 5 }
const RARITY_ABBR = { c: 'common', u: 'uncommon', r: 'rare', m: 'mythic', s: 'special', b: 'bonus' }

const FORMAT_ALIASES = {
  edh: 'commander', cmdr: 'commander', pdh: 'paupercommander', pauperedh: 'paupercommander',
  duelcommander: 'duel', oldschool: 'oldschool', std: 'standard',
}

const CONDITION_ALIASES = {
  nm: 'near_mint', near_mint: 'near_mint', nearmint: 'near_mint', mint: 'near_mint', m: 'near_mint',
  lp: 'lightly_played', sp: 'lightly_played', lightly_played: 'lightly_played', lightlyplayed: 'lightly_played', ex: 'lightly_played',
  mp: 'moderately_played', moderately_played: 'moderately_played', moderatelyplayed: 'moderately_played', gd: 'moderately_played',
  hp: 'heavily_played', heavily_played: 'heavily_played', heavilyplayed: 'heavily_played', pl: 'heavily_played',
  dmg: 'damaged', d: 'damaged', damaged: 'damaged', po: 'damaged',
}

const NUMERIC_FIELD_REFS = {
  pow: 'power', power: 'power', tou: 'toughness', toughness: 'toughness',
  mv: 'mv', cmc: 'mv', manavalue: 'mv', pt: 'pt', powtou: 'pt',
}

const PERMANENT_TYPES = ['artifact', 'creature', 'enchantment', 'land', 'planeswalker', 'battle']

// ── Card accessors (ctx = { card, sf, qty }) ─────────────────────────────────

function frontTypeLine(sf) {
  return String(sf?.type_line || '').split('//')[0].toLowerCase()
}

function cardNames(ctx) {
  const names = [ctx.card?.name, ctx.sf?.name]
  for (const f of ctx.sf?.card_faces || []) names.push(f?.name)
  return [...new Set(names.filter(Boolean).map(n => String(n).toLowerCase()))]
}

function cardColors(sf) {
  if (Array.isArray(sf?.colors) && (sf.colors.length || !sf?.mana_cost)) return new Set(sf.colors)
  const counts = parseManaSymbols(sf?.mana_cost || '')
  const set = new Set()
  for (const sym of Object.keys(counts)) {
    for (const ch of sym.split('/')) if (COLOR_LETTERS.includes(ch)) set.add(ch)
  }
  return set
}

function numericValue(field, ctx) {
  const sf = ctx.sf
  switch (field) {
    case 'mv': return sf?.cmc == null ? null : Number(sf.cmc)
    case 'power': return statNumber(sf?.power)
    case 'toughness': return statNumber(sf?.toughness)
    case 'pt': {
      const p = statNumber(sf?.power); const t = statNumber(sf?.toughness)
      return p == null || t == null ? null : p + t
    }
    default: return null
  }
}

function priceValue(field, ctx) {
  const p = ctx.sf?.prices
  if (!p) return null
  const foil = !!ctx.card?.foil
  const key = field === 'tix' ? 'tix' : foil ? `${field}_foil` : field
  const n = parseFloat(p[key])
  return Number.isFinite(n) && n > 0 ? n : null
}

// ── Term compilation ─────────────────────────────────────────────────────────

function textMatcher(value, regex) {
  if (regex) {
    try {
      const re = new RegExp(value, 'i')
      return hay => re.test(hay)
    } catch {
      return null
    }
  }
  const needle = String(value).toLowerCase()
  return hay => hay.toLowerCase().includes(needle)
}

const IS_PREDICATES = {
  foil: ctx => !!ctx.card?.foil,
  nonfoil: ctx => !ctx.card?.foil,
  altered: ctx => !!ctx.card?.altered,
  misprint: ctx => !!ctx.card?.misprint,
  dfc: ctx => (ctx.sf?.card_faces?.length || 0) > 1 && !!ctx.sf.card_faces[1]?.image_uris,
  split: ctx => (ctx.sf?.card_faces?.length || 0) > 1 && !ctx.sf.card_faces[1]?.image_uris
    && String(ctx.sf?.name || ctx.card?.name || '').includes('//'),
  commander: ctx => {
    const tl = frontTypeLine(ctx.sf)
    return (tl.includes('legendary') && tl.includes('creature'))
      || /can be your commander/i.test(ctx.sf?.oracle_text || '')
  },
  permanent: ctx => PERMANENT_TYPES.some(t => frontTypeLine(ctx.sf).includes(t)),
  spell: ctx => {
    const tl = frontTypeLine(ctx.sf)
    return !!tl && !tl.includes('land')
  },
  historic: ctx => {
    const tl = frontTypeLine(ctx.sf)
    return tl.includes('legendary') || tl.includes('artifact') || tl.includes('saga')
  },
  vanilla: ctx => frontTypeLine(ctx.sf).includes('creature') && !String(ctx.sf?.oracle_text || '').trim(),
  hybrid: ctx => /\{[WUBRG2C]\/[WUBRG]\}/i.test(ctx.sf?.mana_cost || ''),
  phyrexian: ctx => /\/P\}/i.test(ctx.sf?.mana_cost || ''),
  multicolor: ctx => cardColors(ctx.sf).size > 1,
  colorless: ctx => cardColors(ctx.sf).size === 0,
}

/** `is:` values the owned-card filter understands (the help popover reads this). */
export const LOCAL_IS_VALUES = Object.keys(IS_PREDICATES)

/** Fields the owned-card filter understands (the help popover reads this). */
export function isLocallySupportedKeyword(key) {
  return Object.prototype.hasOwnProperty.call(LOCAL_FIELDS, String(key || '').toLowerCase())
}

// Returns a predicate (ctx) => boolean, or null when the term can't be answered
// locally. `negateOp` turns `!=` into a negated `=`/`:` for text fields.
function compileTerm(tok, report) {
  const field = LOCAL_FIELDS[tok.key]
  const { op, value, regex } = tok
  if (!field) { report.ignored.push(tok.raw); return null }
  if (value === '' && !regex) { report.ignored.push(tok.raw); return null }

  const textOnly = op === ':' || op === '=' || op === '!='
  const wrapNe = pred => (op === '!=' ? ctx => !pred(ctx) : pred)

  switch (field) {
    case 'name': {
      if (!textOnly) break
      const m = textMatcher(value, regex)
      if (!m) { report.errors.push(tok.raw); return null }
      return wrapNe(ctx => cardNames(ctx).some(m))
    }
    case 'oracle': {
      if (!textOnly) break
      const m = textMatcher(value, regex)
      if (!m) { report.errors.push(tok.raw); return null }
      const usesTilde = String(value).includes('~')
      return wrapNe(ctx => {
        let text = String(ctx.sf?.oracle_text || '')
        if (usesTilde) {
          for (const n of [ctx.sf?.name, ctx.card?.name, ...(ctx.sf?.card_faces || []).map(f => f?.name)]) {
            if (n) text = text.split(n).join('~')
          }
        }
        return m(text)
      })
    }
    case 'type': {
      if (!textOnly) break
      const m = textMatcher(value, regex)
      if (!m) { report.errors.push(tok.raw); return null }
      return wrapNe(ctx => m(String(ctx.sf?.type_line || '')))
    }
    case 'artist': {
      if (!textOnly) break
      const m = textMatcher(value, regex)
      if (!m) { report.errors.push(tok.raw); return null }
      return wrapNe(ctx => m(String(ctx.sf?.artist || '')))
    }
    case 'color':
    case 'identity': {
      const parsed = parseColorValue(value)
      if (!parsed) { report.errors.push(tok.raw); return null }
      const getSet = field === 'color'
        ? ctx => cardColors(ctx.sf)
        : ctx => new Set(ctx.sf?.color_identity || [])
      if (parsed.count != null) {
        return ctx => numCompare(getSet(ctx).size, op, parsed.count)
      }
      if (parsed.colorless) {
        const want = op === '!=' ? false : true
        return ctx => (getSet(ctx).size === 0) === want
      }
      if (parsed.multi) {
        const want = op === '!=' ? false : true
        return ctx => (getSet(ctx).size > 1) === want
      }
      // Scryfall: `c:` means "at least these colours", `id:` means "fits within".
      const effOp = op === ':' ? (field === 'color' ? '>=' : '<=') : op
      return ctx => setCompare(getSet(ctx), parsed.colors, effOp)
    }
    case 'produces': {
      const parsed = parseColorValue(value)
      const v = String(value).toUpperCase()
      const want = /^[WUBRGC]+$/.test(v) ? new Set(v.split('')) : parsed?.colors
      if (!want) { report.errors.push(tok.raw); return null }
      const effOp = op === ':' ? '>=' : op
      return ctx => setCompare(new Set(ctx.sf?.produced_mana || []), want, effOp)
    }
    case 'mana': {
      const q = parseManaSymbols(value)
      if (!Object.keys(q).length) { report.errors.push(tok.raw); return null }
      return ctx => manaCompare(parseManaSymbols(ctx.sf?.mana_cost || ''), q, op)
    }
    case 'mv':
    case 'power':
    case 'toughness':
    case 'pt': {
      const v = String(value).toLowerCase()
      if (field === 'mv' && (v === 'even' || v === 'odd')) {
        const rem = v === 'even' ? 0 : 1
        const pred = ctx => {
          const n = numericValue('mv', ctx)
          return n != null && Number.isInteger(n) && Math.abs(n % 2) === rem
        }
        return op === '!=' ? ctx => !pred(ctx) : pred
      }
      const ref = NUMERIC_FIELD_REFS[v]
      if (ref) return ctx => numCompare(numericValue(field, ctx), op, numericValue(ref, ctx))
      const n = statNumber(v)
      if (n == null) { report.errors.push(tok.raw); return null }
      return ctx => numCompare(numericValue(field, ctx), op, n)
    }
    case 'usd':
    case 'eur':
    case 'tix': {
      const n = parseFloat(value)
      if (!Number.isFinite(n)) { report.errors.push(tok.raw); return null }
      return ctx => numCompare(priceValue(field, ctx), op, n)
    }
    case 'qty': {
      const n = parseFloat(value)
      if (!Number.isFinite(n)) { report.errors.push(tok.raw); return null }
      return ctx => numCompare(Number(ctx.qty ?? ctx.card?.qty ?? 1), op, n)
    }
    case 'rarity': {
      const v = String(value).toLowerCase()
      const name = RARITY_ABBR[v] || Object.keys(RARITY_RANK).find(r => r.startsWith(v))
      if (!name) { report.errors.push(tok.raw); return null }
      const rank = RARITY_RANK[name]
      return ctx => {
        const r = RARITY_RANK[String(ctx.sf?.rarity || '').toLowerCase()]
        return r != null && numCompare(r, op, rank)
      }
    }
    case 'set': {
      if (!textOnly) break
      const v = String(value).toLowerCase()
      return wrapNe(ctx => String(ctx.card?.set_code || ctx.sf?.set_code || '').toLowerCase() === v)
    }
    case 'number': {
      const v = String(value).toLowerCase()
      const n = /^\d+$/.test(v) ? Number(v) : null
      return ctx => {
        const raw = String(ctx.card?.collector_number || ctx.sf?.collector_number || '').toLowerCase()
        if (n != null && /^\d+$/.test(raw)) return numCompare(Number(raw), op, n)
        if (op === ':' || op === '=') return raw === v
        if (op === '!=') return raw !== v
        return false
      }
    }
    case 'format':
    case 'banned':
    case 'restricted': {
      if (!textOnly) break
      const v = String(value).toLowerCase()
      const fmt = FORMAT_ALIASES[v] || v
      const pred = field === 'format'
        ? ctx => {
          const s = ctx.sf?.legalities?.[fmt]
          return s === 'legal' || s === 'restricted'
        }
        : ctx => ctx.sf?.legalities?.[fmt] === field
      return wrapNe(pred)
    }
    case 'keyword': {
      if (!textOnly) break
      const v = String(value).toLowerCase()
      return wrapNe(ctx => (ctx.sf?.keywords || []).some(k => String(k).toLowerCase() === v))
    }
    case 'lang': {
      if (!textOnly) break
      const v = String(value).toLowerCase()
      if (v === 'any') return () => true
      return wrapNe(ctx => String(ctx.card?.language || ctx.sf?.lang || 'en').toLowerCase() === v)
    }
    case 'condition': {
      if (!textOnly) break
      const want = CONDITION_ALIASES[String(value).toLowerCase()]
      if (!want) { report.errors.push(tok.raw); return null }
      return wrapNe(ctx => (ctx.card?.condition || 'near_mint') === want)
    }
    case 'is':
    case 'not': {
      if (!textOnly) break
      const pred = IS_PREDICATES[String(value).toLowerCase()]
      if (!pred) { report.ignored.push(tok.raw); return null }
      const negate = (field === 'not') !== (op === '!=')
      return negate ? ctx => !pred(ctx) : pred
    }
    default:
      break
  }
  // Known field, unsupported operator for it (e.g. `t>creature`).
  report.errors.push(tok.raw)
  return null
}

// ── Parser ───────────────────────────────────────────────────────────────────
//
// Grammar (Scryfall's precedence: AND binds tighter than OR):
//   or    := and ( 'or' and )*
//   and   := unary+
//   unary := '-' unary | primary
//   primary := '(' or ')' | term | word | exact
//
// Nodes compile straight to predicates. A term that can't be answered locally
// compiles to null and simply drops out — `(wm:orzhov or t:goblin)` filters on
// t:goblin alone, the same way Scryfall ignores a term it doesn't understand.

function makeAnd(children) {
  const kids = children.filter(Boolean)
  if (!kids.length) return null
  if (kids.length === 1) return kids[0]
  return ctx => {
    for (const k of kids) if (!k(ctx)) return false
    return true
  }
}

function makeOr(children) {
  const kids = children.filter(Boolean)
  if (!kids.length) return null
  if (kids.length === 1) return kids[0]
  return ctx => {
    for (const k of kids) if (k(ctx)) return true
    return false
  }
}

/**
 * Parse a query for the owned-card filter.
 *
 * Returns `{ predicate, ignored, errors }`:
 *   predicate — (ctx) => boolean, or null when nothing in the query is
 *               answerable locally (callers then keep every row)
 *   ignored   — raw terms that are valid Scryfall syntax but can't be answered
 *               from owned-card data (shown to the user)
 *   errors    — raw terms with a value the keyword doesn't accept
 */
export function parseSearchQuery(query) {
  const tokens = tokenize(query)
  const report = { ignored: [], errors: [] }
  let pos = 0
  const peek = () => tokens[pos]

  function parseOr() {
    const branches = [parseAnd()]
    while (peek()?.t === 'or') {
      pos++
      branches.push(parseAnd())
    }
    return makeOr(branches)
  }

  function parseAnd() {
    const parts = []
    while (pos < tokens.length) {
      const tok = peek()
      if (tok.t === 'or' || tok.t === ')') break
      parts.push(parseUnary())
    }
    return makeAnd(parts)
  }

  function parseUnary() {
    const tok = peek()
    if (tok?.t === '-') {
      pos++
      if (pos >= tokens.length) return null
      const inner = parseUnary()
      return inner ? ctx => !inner(ctx) : null
    }
    return parsePrimary()
  }

  function parsePrimary() {
    const tok = tokens[pos++]
    if (!tok) return null
    if (tok.t === '(') {
      const inner = parseOr()
      if (peek()?.t === ')') pos++
      return inner
    }
    if (tok.t === 'term') return compileTerm(tok, report)
    if (tok.t === 'exact') {
      const v = tok.value.toLowerCase()
      return ctx => cardNames(ctx).includes(v)
    }
    if (tok.t === 'word') {
      const v = tok.value.toLowerCase()
      return ctx => cardNames(ctx).some(n => n.includes(v))
    }
    // Stray ')' or 'or' with nothing before it — skip.
    return null
  }

  const parts = []
  while (pos < tokens.length) {
    const before = pos
    parts.push(parseOr())
    if (peek()?.t === ')') pos++ // unbalanced close paren at top level
    if (pos === before) pos++
  }
  return { predicate: makeAnd(parts), ignored: report.ignored, errors: report.errors }
}

let _lastQuery = null
let _lastParsed = null

/** Memoised parse — the filter runs once per keystroke over thousands of rows. */
export function parseSearchQueryCached(query) {
  if (query !== _lastQuery) {
    _lastQuery = query
    _lastParsed = parseSearchQuery(query)
  }
  return _lastParsed
}

/** Evaluate a parsed query against one owned row. ctx = { card, sf, qty }. */
export function matchesSearch(parsed, ctx) {
  if (!parsed?.predicate) return true
  return parsed.predicate(ctx)
}
