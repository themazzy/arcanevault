import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock the scryfall module BEFORE importing deckBuilderApi so the `const sfFetch = sfGet`
// closure binds to our mock instead of the real rate-limited fetch.
vi.mock('./scryfall', () => ({
  sfGet: vi.fn(),
  sfUrl: (u) => u,
  // getCardImageUri now delegates here; mirror the real lookup so meta tests pass.
  getImageUri: (c, size = 'normal') =>
    c?.image_uris?.[size] ?? c?.card_faces?.[0]?.image_uris?.[size] ?? null,
  scryfallImageAtSize: (url) => url,
  // Reached transitively: deckPrintingResolution reads prices through this to
  // pick the cheapest printing. These fixtures carry no prices, so the real
  // behaviour under test is the unpriced newest-English fallback.
  getPrice: (card, foil) => {
    const value = parseFloat(card?.prices?.[foil ? 'eur_foil' : 'eur'] || 0)
    return value || null
  },
}))

vi.mock('./supabase', () => ({ sb: { from: vi.fn(), rpc: vi.fn() } }))

import {
  parseTextDecklist, parseImportUrl, searchCards, fetchPaperPrintings,
  getDeckBuilderCardMeta, importProxyUrl,
  fetchRecommendationMetadataByNames, recommendationMetadataRowToCard, RECOMMENDATION_META_CONCURRENCY,
  RECOMMENDATION_META_BATCH,
  pickAutomaticDeckPrinting, FORMATS, nameToSlug, getEdhrecPartnerSlugCandidates,
  fetchEdhrecCommander,
  importFromArchidekt, importFromMoxfield,
  fetchRandomCommander, fetchRandomPartner, searchCommanders,
} from './deckBuilderApi'
import { EDH_FORMAT_IDS } from './commanderBracket'
import { sfGet } from './scryfall'
import { sb } from './supabase'

describe('importProxyUrl', () => {
  it('builds worker proxy URLs on the prod origin', () => {
    expect(importProxyUrl('archidekt', '123456')).toBe('https://deckloom.app/api/import/archidekt/123456')
    expect(importProxyUrl('moxfield', 'aBc_-9')).toBe('https://deckloom.app/api/import/moxfield/aBc_-9')
    expect(importProxyUrl('goldfish', '987')).toBe('https://deckloom.app/api/import/goldfish/987')
  })
  it('escapes ids so they cannot extend the path', () => {
    expect(importProxyUrl('moxfield', 'a/b')).toBe('https://deckloom.app/api/import/moxfield/a%2Fb')
  })
})

describe('nameToSlug (EDHREC commander slugs)', () => {
  // Regression: hyphens were stripped with the rest of the punctuation, so
  // "Nine-Fingers Keene" became ninefingers-keene and every EDHREC page 403'd.
  it('keeps a printed hyphen as a word break', () => {
    expect(nameToSlug('Nine-Fingers Keene')).toBe('nine-fingers-keene')
    expect(nameToSlug("Will-o'-the-Wisp")).toBe('will-o-the-wisp')
  })

  it('drops apostrophes and commas without splitting the word', () => {
    expect(nameToSlug("Atraxa, Praetors' Voice")).toBe('atraxa-praetors-voice')
    expect(nameToSlug('Krenko, Mob Boss')).toBe('krenko-mob-boss')
  })

  it('transliterates diacritics instead of deleting the letter', () => {
    expect(nameToSlug('Jötun Grunt')).toBe('jotun-grunt')
  })
})

describe('getEdhrecPartnerSlugCandidates', () => {
  it('combines both commander slugs, alphabetical order first', () => {
    const out = getEdhrecPartnerSlugCandidates('Tymna the Weaver', 'Thrasios, Triton Hero')
    // canonical (sorted) form is the first candidate for the pair
    expect(out[0]).toBe('thrasios-triton-hero-tymna-the-weaver')
    // both orders present as fallbacks (EDHREC serves either)
    expect(out).toContain('tymna-the-weaver-thrasios-triton-hero')
  })

  it('handles a Background pairing the same way', () => {
    const out = getEdhrecPartnerSlugCandidates('Wilson, Refined Grizzly', 'Agent of the Iron Throne')
    expect(out).toContain('agent-of-the-iron-throne-wilson-refined-grizzly')
  })

  it('dedupes', () => {
    const out = getEdhrecPartnerSlugCandidates('Krenko, Mob Boss', 'Krenko, Mob Boss')
    expect(out).toEqual([...new Set(out)])
  })
})

describe('FORMATS', () => {
  // commanderBracket keeps its own EDH-format-id set (to stay out of this
  // module's supabase/scryfall dependency graph) — catch any drift here.
  it('isEDH flags stay in sync with commanderBracket EDH_FORMAT_IDS', () => {
    const edhIds = FORMATS.filter(f => f.isEDH).map(f => f.id).sort()
    expect(edhIds).toEqual([...EDH_FORMAT_IDS].sort())
  })
})

describe('getDeckBuilderCardMeta', () => {
  // Every deck add path — normal search, recs, import, AND the commander
  // picker — builds its deck_cards row from this helper. The commander picker
  // used to hand-roll its row with the 'art_crop' image, which rendered the
  // commander as an art card in the deck list.
  it('uses the normal-size card image, never art_crop', () => {
    const meta = getDeckBuilderCardMeta({
      id: 'sf-1', set: 'who', collector_number: '42', type_line: 'Legendary Creature',
      mana_cost: '{2}{G}{U}', cmc: 4, color_identity: ['G', 'U'],
      image_uris: { normal: 'https://img/normal.jpg', art_crop: 'https://img/art.jpg' },
    })
    expect(meta.image_uri).toBe('https://img/normal.jpg')
  })

  it('falls back to the first face for image and text fields on multi-face cards', () => {
    const meta = getDeckBuilderCardMeta({
      id: 'sf-2', set: 'mid', collector_number: '7', cmc: 2, color_identity: ['W'],
      card_faces: [
        { type_line: 'Legendary Creature — Human', mana_cost: '{1}{W}', image_uris: { normal: 'https://img/front.jpg', art_crop: 'https://img/front-art.jpg' } },
        { type_line: 'Legendary Creature — Spirit', mana_cost: '', image_uris: { normal: 'https://img/back.jpg' } },
      ],
    })
    expect(meta.image_uri).toBe('https://img/front.jpg')
    expect(meta.type_line).toBe('Legendary Creature — Human')
    expect(meta.mana_cost).toBe('{1}{W}')
  })
})

describe('recommendation metadata', () => {
  beforeEach(() => { sb.rpc.mockReset() })

  it('maps an RPC row into the existing Scryfall-like card shape', () => {
    expect(recommendationMetadataRowToCard({
      requested_name: 'Ashling, Rekindled',
      scryfall_id: 'print-1', oracle_id: 'oracle-1', name: 'Sol Ring', lang: 'en',
      set_code: 'cmm', collector_number: '396', type_line: 'Artifact',
      mana_cost: '{1}', cmc: 1, color_identity: [], image_uri: 'https://img/normal.jpg',
      art_crop_uri: 'https://img/art.jpg', oracle_text: '{T}: Add {C}{C}.',
      legalities: { commander: 'legal' }, keywords: [], colors: [], produced_mana: ['C'],
    })).toMatchObject({
      requested_name: 'Ashling, Rekindled', id: 'print-1', oracle_id: 'oracle-1', name: 'Sol Ring', set: 'cmm', lang: 'en',
      collector_number: '396', legalities: { commander: 'legal' },
      image_uris: {
        small: 'https://img/normal.jpg', normal: 'https://img/normal.jpg',
        large: 'https://img/normal.jpg', art_crop: 'https://img/art.jpg',
      },
    })
  })

  it('deduplicates names and resolves them through the bounded Supabase RPC', async () => {
    sb.rpc.mockResolvedValue({
      data: [{ scryfall_id: 'print-1', oracle_id: 'oracle-1', name: 'Sol Ring', set_code: 'cmm', legalities: {} }],
      error: null,
    })

    const cards = await fetchRecommendationMetadataByNames(['Sol Ring', 'Sol Ring', ''])

    expect(sb.rpc).toHaveBeenCalledWith('get_recommendation_card_metadata', {
      requested_names: ['Sol Ring'],
    })
    expect(cards).toHaveLength(1)
    expect(cards[0].id).toBe('print-1')
  })

  it('batches every recommendation instead of truncating cards below the fold', async () => {
    const names = Array.from({ length: 305 }, (_, index) => `Card ${index}`)
    sb.rpc.mockImplementation(async (_fn, { requested_names }) => ({
      data: requested_names.map((name, index) => ({
        scryfall_id: `${name}-${index}`,
        oracle_id: `oracle-${name}`,
        name,
        set_code: 'tst',
        legalities: { commander: 'legal' },
      })),
      error: null,
    }))

    const cards = await fetchRecommendationMetadataByNames(names)

    const sizes = sb.rpc.mock.calls.map(call => call[1].requested_names.length)
    expect(sizes.reduce((sum, n) => sum + n, 0)).toBe(305)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(RECOMMENDATION_META_BATCH)
    expect(cards).toHaveLength(305)
    expect(cards.at(-1).name).toBe('Card 304')
  })

  // The batches don't read each other's results, so a ~250-name build plan used
  // to wait for the sum of four independent queries on the slowest RPC on the
  // panel-open path. Bounded rather than unbounded: batch size exists because
  // this RPC's cost is superlinear and sits near the statement timeout.
  it('runs batches concurrently, up to the concurrency limit', async () => {
    const names = Array.from({ length: RECOMMENDATION_META_BATCH * 4 }, (_, i) => `Card ${i}`)
    let inFlight = 0
    let peak = 0
    sb.rpc.mockImplementation(async (_fn, { requested_names }) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise(resolve => setTimeout(resolve, 0))
      inFlight -= 1
      return {
        data: requested_names.map(name => ({
          scryfall_id: `id-${name}`, oracle_id: `oracle-${name}`, name, set_code: 'tst', legalities: {},
        })),
        error: null,
      }
    })

    const cards = await fetchRecommendationMetadataByNames(names)

    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(RECOMMENDATION_META_CONCURRENCY)
    expect(cards).toHaveLength(RECOMMENDATION_META_BATCH * 4)
  })

  // A build plan asks for ~250 names at once. One timing-out batch used to throw
  // away the whole result, which silently demoted every unowned EDHREC
  // suggestion to header/type classification (mana dorks became "Creatures" ->
  // Synergy rather than Ramp) with cmc 0 across the pool. Keep the rows we got.
  it('keeps the batches that succeeded when one of them fails', async () => {
    const names = Array.from({ length: RECOMMENDATION_META_BATCH * 2 }, (_, i) => `Card ${i}`)
    sb.rpc.mockImplementation(async (_fn, { requested_names }) => {
      // Fail every attempt that contains this one name, retry splits included.
      if (requested_names.includes('Card 0')) {
        return { data: null, error: new Error('canceling statement due to statement timeout') }
      }
      return {
        data: requested_names.map(name => ({
          scryfall_id: `id-${name}`, oracle_id: `oracle-${name}`, name, set_code: 'tst', legalities: {},
        })),
        error: null,
      }
    })

    const cards = await fetchRecommendationMetadataByNames(names)

    // The failing batch is retried as halves, so the half without 'Card 0' still lands.
    expect(cards.length).toBeGreaterThan(RECOMMENDATION_META_BATCH)
    expect(cards.some(c => c.name === 'Card 0')).toBe(false)
    expect(cards.some(c => c.name === `Card ${RECOMMENDATION_META_BATCH * 2 - 1}`)).toBe(true)
  })

  it('retries a failed batch once before giving up on it', async () => {
    sb.rpc
      .mockResolvedValueOnce({ data: null, error: new Error('statement timeout') })
      .mockResolvedValueOnce({
        data: [{ scryfall_id: 'print-1', oracle_id: 'oracle-1', name: 'Sol Ring', set_code: 'cmm', legalities: {} }],
        error: null,
      })

    const cards = await fetchRecommendationMetadataByNames(['Sol Ring'])

    expect(sb.rpc).toHaveBeenCalledTimes(2)
    expect(cards).toHaveLength(1)
  })

  it('surfaces RPC failures to callers when nothing at all resolved', async () => {
    sb.rpc.mockResolvedValue({ data: null, error: new Error('rpc unavailable') })
    await expect(fetchRecommendationMetadataByNames(['Sol Ring'])).rejects.toThrow('rpc unavailable')
  })
})

describe('pickAutomaticDeckPrinting', () => {
  it('prefers an English printing over a newer foreign printing', () => {
    const zh = { id: 'zh-new', lang: 'zhs' }
    const en = { id: 'en-old', lang: 'en' }
    expect(pickAutomaticDeckPrinting([zh, en])).toBe(en)
  })

  it('uses an English recommendation fallback before unknown catalog rows', () => {
    const unknown = { id: 'legacy', lang: null }
    const fallback = { id: 'oracle-en', lang: 'en' }
    expect(pickAutomaticDeckPrinting([unknown], fallback)).toBe(fallback)
  })

  it('keeps the previous fallback when no English identity is known', () => {
    const first = { id: 'legacy', lang: null }
    expect(pickAutomaticDeckPrinting([first])).toBe(first)
  })
})

describe('parseTextDecklist', () => {
  it('parses simple qty + name', () => {
    const result = parseTextDecklist('4 Lightning Bolt')
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ name: 'Lightning Bolt', qty: 4, foil: false })
  })

  it('parses "4x" quantity', () => {
    const [card] = parseTextDecklist('4x Lightning Bolt')
    expect(card.qty).toBe(4)
    expect(card.name).toBe('Lightning Bolt')
  })

  it('defaults qty to 1 when missing', () => {
    const [card] = parseTextDecklist('Lightning Bolt')
    expect(card.qty).toBe(1)
  })

  it('extracts set code in parentheses + collector number', () => {
    const [card] = parseTextDecklist('4 Lightning Bolt (M10) 155')
    expect(card.setCode).toBe('m10')
    expect(card.collectorNumber).toBe('155')
    expect(card.name).toBe('Lightning Bolt')
  })

  it('extracts set code in brackets', () => {
    const [card] = parseTextDecklist('4 Lightning Bolt [M10]')
    expect(card.setCode).toBe('m10')
  })

  describe('foil markers (MD-001)', () => {
    it('detects MTGO *F* marker between qty and name', () => {
      const [card] = parseTextDecklist('4 *F* Lightning Bolt')
      expect(card.foil).toBe(true)
      expect(card.name).toBe('Lightning Bolt')
    })

    it('detects [Foil] suffix at end of line', () => {
      const [card] = parseTextDecklist('4 Lightning Bolt [Foil]')
      expect(card.foil).toBe(true)
      expect(card.name).toBe('Lightning Bolt')
    })

    it('detects (foil) suffix at end of line', () => {
      const [card] = parseTextDecklist('4 Lightning Bolt (foil)')
      expect(card.foil).toBe(true)
      expect(card.name).toBe('Lightning Bolt')
    })

    it('does NOT match foil-like substring inside a card name (anchored)', () => {
      // Hypothetical: "(foil)" embedded mid-line but not at end shouldn't strip if not anchored.
      // Real-world card names don't contain "(foil)", but defensive anchoring matters.
      const [card] = parseTextDecklist('4 Lightning Bolt (M10) 155')
      expect(card.foil).toBe(false)
      expect(card.name).toBe('Lightning Bolt')
    })

    it('handles foil + set + collector number combined', () => {
      const [card] = parseTextDecklist('4 Lightning Bolt (M10) 155 [Foil]')
      expect(card.foil).toBe(true)
      expect(card.setCode).toBe('m10')
      expect(card.collectorNumber).toBe('155')
    })
  })

  describe('section headers', () => {
    it('routes cards under Sideboard: to sideboard', () => {
      const result = parseTextDecklist('4 Lightning Bolt\nSideboard:\n1 Counterspell')
      expect(result).toHaveLength(2)
      expect(result[0].board).toBe('main')
      expect(result[1].board).toBe('side')
    })

    it('flags commander cards', () => {
      const result = parseTextDecklist('Commander:\n1 Atraxa, Praetors Voice\nDeck:\n4 Sol Ring')
      expect(result[0].isCommander).toBe(true)
      expect(result[1].isCommander).toBe(false)
    })

    it('preserves an Attractions section and exact suffixed collector number', () => {
      const result = parseTextDecklist('Attractions:\n1 Balloon Stand (UNF) 200d')
      expect(result[0]).toMatchObject({
        name: 'Balloon Stand', board: 'attraction',
        setCode: 'unf', collectorNumber: '200d',
      })
    })

    it('skips // comments', () => {
      const result = parseTextDecklist('// my deck\n4 Lightning Bolt')
      expect(result).toHaveLength(1)
    })
  })
})

describe('external Attraction zones', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('maps Archidekt Attraction categories', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      name: 'Myra', deckFormat: 3,
      categories: [{ name: 'Attraction', isPremier: false }],
      cards: [{ quantity: 1, categories: ['Attraction'], card: {
        uid: 'sf-200d', collectorNumber: '200d', edition: { editioncode: 'unf' },
        oracleCard: { name: 'Balloon Stand' },
      } }],
    }) })
    const result = await importFromArchidekt('123')
    expect(result.cards[0]).toMatchObject({ board: 'attraction', scryfallId: 'sf-200d', collectorNumber: '200d' })
  })

  it('maps Moxfield dedicated attractions', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      name: 'Myra', format: 'commander',
      attractions: { one: { quantity: 1, card: { name: 'Balloon Stand', scryfall_id: 'sf-200d', set: 'unf', cn: '200d' } } },
    }) })
    const result = await importFromMoxfield('abc123')
    expect(result.cards[0]).toMatchObject({ board: 'attraction', scryfallId: 'sf-200d', collectorNumber: '200d' })
  })
})

describe('parseImportUrl (MD-002)', () => {
  it('matches archidekt deck URLs', () => {
    expect(parseImportUrl('https://archidekt.com/decks/12345')).toEqual({ source: 'archidekt', id: '12345' })
  })

  it('matches valid moxfield deck URLs', () => {
    expect(parseImportUrl('https://www.moxfield.com/decks/abc123_xyz-Z')).toEqual({ source: 'moxfield', id: 'abc123_xyz-Z' })
  })

  it('matches moxfield URL with trailing slash', () => {
    const result = parseImportUrl('https://www.moxfield.com/decks/abcDEF12345/')
    expect(result?.source).toBe('moxfield')
    expect(result?.id).toBe('abcDEF12345')
  })

  it('rejects too-short slugs that look like routes', () => {
    // "/decks/help" should NOT be parsed as a deck ID — the regex requires {6,40} chars
    expect(parseImportUrl('https://www.moxfield.com/decks/help')).toBeNull()
  })

  it('rejects too-long random strings', () => {
    const longStr = 'a'.repeat(100)
    expect(parseImportUrl(`https://www.moxfield.com/decks/${longStr}`)).toBeNull()
  })

  it('matches mtggoldfish deck URLs', () => {
    expect(parseImportUrl('https://www.mtggoldfish.com/deck/9876543')).toEqual({ source: 'goldfish', id: '9876543' })
  })

  it('returns null for unrecognized URLs', () => {
    expect(parseImportUrl('https://example.com/foo')).toBeNull()
  })
})

describe('searchCards — Supabase catalogue search', () => {
  beforeEach(() => {
    sfGet.mockReset()
    sb.rpc.mockReset()
  })
  afterEach(() => { vi.restoreAllMocks() })

  it.each(['', ' ', 'a', 'so', ' so '])('does not query a plain name shorter than three characters: %j', async query => {
    const result = await searchCards({ query })
    expect(result).toEqual({ cards: [], hasMore: false })
    expect(sb.rpc).not.toHaveBeenCalled()
    expect(sfGet).not.toHaveBeenCalled()
  })

  it('queries the paginated Supabase RPC and maps stored metadata', async () => {
    sb.rpc
      .mockResolvedValueOnce({
        data: [{
          scryfall_id: 'bolt-id',
          oracle_id: 'bolt-oracle',
          name: 'Lightning Bolt',
          type_line: 'Instant',
          image_uri: 'https://img.example/oracle-bolt.jpg',
        }],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [{
          requested_name: 'Lightning Bolt',
          scryfall_id: 'cheap-bolt-id',
          oracle_id: 'bolt-oracle',
          name: 'Lightning Bolt',
          set_code: 'clb',
          collector_number: '187',
          lang: 'en',
          image_uri: 'https://img.example/cheap-bolt.jpg',
          selected_price: '1.22',
          selected_foil: false,
        }],
        error: null,
      })

    const result = await searchCards({ query: '  lightning bolt  ', page: 2, priceSource: 'cardmarket_trend' })

    expect(sb.rpc).toHaveBeenCalledWith('search_deck_builder_cards', {
      search_term: 'lightning bolt',
      page_size: 41,
      page_offset: 40,
    })
    expect(sb.rpc).toHaveBeenCalledWith('get_deck_builder_display_printings', {
      card_names: ['Lightning Bolt'],
      price_source: 'cardmarket_trend',
    })
    expect(result).toMatchObject({ hasMore: false })
    expect(result.cards[0]).toMatchObject({
      id: 'cheap-bolt-id',
      oracle_id: 'bolt-oracle',
      name: 'Lightning Bolt',
      type_line: 'Instant',
      set: 'clb',
      display_price: 1.22,
      display_finish: 'Non-foil',
    })
    expect(result.cards[0].image_uris.normal).toBe('https://img.example/cheap-bolt.jpg')
    expect(sfGet).not.toHaveBeenCalled()
  })

  it('uses the extra row only to signal another page', async () => {
    sb.rpc.mockResolvedValueOnce({
      data: Array.from({ length: 41 }, (_, index) => ({
        scryfall_id: `card-${index}`,
        name: `Card ${index}`,
      })),
      error: null,
    })

    const result = await searchCards({ query: 'card' })

    expect(result.cards).toHaveLength(40)
    expect(result.hasMore).toBe(true)
    expect(result.cards.at(-1).name).toBe('Card 39')
  })

  it('returns a recoverable error state when the RPC fails', async () => {
    sb.rpc.mockResolvedValueOnce({ data: null, error: { message: 'offline' } })

    await expect(searchCards({ query: 'void' })).resolves.toEqual({
      cards: [],
      hasMore: false,
      error: true,
    })
    expect(sfGet).not.toHaveBeenCalled()
  })
})

describe('fetchPaperPrintings — face-name collision', () => {
  beforeEach(() => { sfGet.mockReset() })
  afterEach(() => { vi.restoreAllMocks() })

  // Scryfall's `!"name"` matches face names too, so an MDFC like
  // "Naktamun Lorespinner // Wheel of Fortune" leaks into results when
  // requesting printings of plain "Wheel of Fortune". Without the name filter,
  // resolvePreferredDeckPrinting would pick the Naktamun printing and the
  // wrong card would be added to the deck.
  it('filters out cards whose primary name does not match exactly', async () => {
    sfGet.mockResolvedValueOnce({
      data: [
        { id: 'naktamun', name: 'Naktamun Lorespinner // Wheel of Fortune' },
        { id: 'wof-1', name: 'Wheel of Fortune', set: 'lea' },
        { id: 'wof-2', name: 'Wheel of Fortune', set: '3ed' },
      ],
    })
    const printings = await fetchPaperPrintings('Wheel of Fortune')
    expect(printings.map(p => p.id)).toEqual(['wof-1', 'wof-2'])
  })

  it('keeps multi-face cards when the full name is requested', async () => {
    sfGet.mockResolvedValueOnce({
      data: [{ id: 'fi-1', name: 'Fire // Ice' }],
    })
    const printings = await fetchPaperPrintings('Fire // Ice')
    expect(printings).toHaveLength(1)
  })
})

describe('fetchEdhrecCommander', () => {
  afterEach(() => { vi.restoreAllMocks() })

  // Minimal EDHREC commander page in the CURRENT schema: per-card deck count is
  // `num_decks` (was `inclusion`), and cardviews carry no cmc/type any more.
  const edhrecPage = {
    container: { json_dict: { cardlists: [{
      header: 'High Synergy Cards',
      tag: 'highsynergycards',
      cardviews: [
        { name: 'Slick Sequence', sanitized: 'slick-sequence', num_decks: 2525, potential_decks: 2782, synergy: 0.87 },
        { name: 'Expressive Iteration', sanitized: 'expressive-iteration', num_decks: 2487, potential_decks: 2782, synergy: 0.65 },
      ],
    }] } },
    commanders: [{ name: 'Lilah, Undefeated Slickshot' }],
    panels: { taglinks: [] },
  }

  it('maps num_decks → inclusion so recommendation ranking is non-zero', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => edhrecPage })
    const res = await fetchEdhrecCommander('Lilah, Undefeated Slickshot')
    const cards = res.categories[0].cards
    expect(cards[0]).toMatchObject({ name: 'Slick Sequence', inclusion: 2525, potentialDecks: 2782 })
    expect(cards[1].inclusion).toBe(2487)
  })

  // EDHREC answers a non-canonical slug with 200 and a `{redirect}` body, not a
  // 404. Only the status was checked, so the stub counted as the commander's
  // page: the caller stopped trying slugs and the build assistant got zero
  // recommendations. Observed on Rasaad yn Bashir + Guild Artisan, where the
  // alphabetical pair slug is tried first and is the non-canonical one.
  const pathsFetched = () => global.fetch.mock.calls.map(c => c[0])

  it('follows a redirect stub to the canonical page', async () => {
    global.fetch = vi.fn().mockImplementation(async url => ({
      ok: true,
      json: async () => (url.includes('guild-artisan-rasaad-yn-bashir')
        ? { redirect: '/commanders/rasaad-yn-bashir-guild-artisan' }
        : edhrecPage),
    }))

    const res = await fetchEdhrecCommander('Rasaad yn Bashir', 'commander', { partnerName: 'Guild Artisan' })

    expect(res.categories[0].cards).toHaveLength(2)
    expect(pathsFetched().some(u => u.endsWith('commanders/rasaad-yn-bashir-guild-artisan.json'))).toBe(true)
  })

  it('stops after one redirect hop rather than following a loop', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ redirect: '/commanders/loop' }) })
    const res = await fetchEdhrecCommander('Looping Commander')
    expect(res).toBeNull()
    expect(global.fetch.mock.calls.length).toBeLessThan(10)
  })

  // Belt and braces for the same failure: even if a stub cannot be followed,
  // a page carrying no card lists must not end the slug search. The pair page
  // returning nothing has to fall through to the commander's solo page.
  // Distinct names from the redirect test above — the module's slug cache is
  // per-session, and reusing them would answer from it without fetching.
  it('falls through to the next slug when a page has no card lists', async () => {
    global.fetch = vi.fn().mockImplementation(async url => ({
      ok: true,
      json: async () => (url.includes('agent-of-the-iron-throne')
        ? { container: { json_dict: { cardlists: [] } } }
        : edhrecPage),
    }))

    const res = await fetchEdhrecCommander('Wilson, Refined Grizzly', 'commander', {
      partnerName: 'Agent of the Iron Throne',
    })

    expect(res.categories[0].cards).toHaveLength(2)
    expect(pathsFetched().some(u => u.endsWith('commanders/wilson-refined-grizzly.json'))).toBe(true)
  })
})

describe('searchCommanders', () => {
  beforeEach(() => { sfGet.mockReset(); sfGet.mockResolvedValue({ data: [] }) })
  const lastUrl = () => decodeURIComponent(sfGet.mock.calls.at(-1)[0])

  it('excludes Backgrounds from the primary commander picker', async () => {
    await searchCommanders('artisan')
    expect(lastUrl()).toContain('-type:background')
  })

  // The companion scope is a different question entirely (Lurrus, Yorion …) and
  // must not inherit the commander filter.
  it('leaves the companion scope alone', async () => {
    await searchCommanders('lurrus', 'companion')
    expect(lastUrl()).toContain('keyword:companion')
    expect(lastUrl()).not.toContain('-type:background')
  })
})

describe('fetchRandomCommander', () => {
  beforeEach(() => { sfGet.mockReset() })

  function lastQuery() {
    const url = sfGet.mock.calls.at(-1)[0]
    return decodeURIComponent(new URL(url).searchParams.get('q'))
  }

  it('rolls only paper, commander-legal commanders', async () => {
    sfGet.mockResolvedValue({ object: 'card', name: 'Krenko, Mob Boss' })
    const card = await fetchRandomCommander()
    expect(card.name).toBe('Krenko, Mob Boss')
    expect(lastQuery()).toBe('is:commander -type:background legal:commander game:paper')
  })

  // Scryfall counts Backgrounds as commanders because they can sit in a command
  // zone — but only ever beside a "Choose a Background" commander, never alone.
  // 30 of the 3,411 cards in this pool were Backgrounds, so roughly 1 roll in
  // 114 produced a commander the user could not legally build around, and the
  // picker offers a Background no partner search to rescue it with.
  it('never rolls a Background as the sole commander', async () => {
    sfGet.mockResolvedValue({ object: 'card', name: 'Krenko, Mob Boss' })
    await fetchRandomCommander()
    expect(lastQuery()).toContain('-type:background')
  })

  it('excludes the current commander so a re-roll always changes the card', async () => {
    sfGet.mockResolvedValue({ object: 'card', name: 'Atraxa, Praetors\' Voice' })
    await fetchRandomCommander({ excludeName: 'Krenko, Mob Boss' })
    expect(lastQuery()).toContain('-!"Krenko, Mob Boss"')
  })

  // /cards/random is a plain GET: a cached response would hand back the same
  // commander on every roll of a session.
  it('bypasses the HTTP cache', async () => {
    sfGet.mockResolvedValue({ object: 'card', name: 'Krenko, Mob Boss' })
    await fetchRandomCommander()
    expect(sfGet.mock.calls.at(-1)[1]).toEqual({ noCache: true })
  })

  it('returns null when the roll finds nothing (Scryfall 404s an empty search)', async () => {
    sfGet.mockResolvedValue(null)
    expect(await fetchRandomCommander()).toBeNull()
  })
})

describe('fetchRandomPartner', () => {
  beforeEach(() => { sfGet.mockReset() })

  it('rolls from the same pool the partner picker lists', async () => {
    sfGet.mockResolvedValue({ object: 'card', name: 'Thrasios, Triton Hero' })
    const card = await fetchRandomPartner({ type: 'partner', label: 'Partner' }, 'Tymna the Weaver')
    expect(card.name).toBe('Thrasios, Triton Hero')
    const q = decodeURIComponent(new URL(sfGet.mock.calls.at(-1)[0]).searchParams.get('q'))
    expect(q).toContain('is:partner')
    expect(q).toContain('legal:commander')
    expect(q).toContain('-!"Tymna the Weaver"')
  })

  it('rolls a Background for a Choose a Background commander', async () => {
    sfGet.mockResolvedValue({ object: 'card', name: 'Criminal Past' })
    await fetchRandomPartner({ type: 'choose-background', label: 'Choose a Background' }, 'Wilson, Refined Grizzly')
    const q = decodeURIComponent(new URL(sfGet.mock.calls.at(-1)[0]).searchParams.get('q'))
    expect(q).toContain('type:background')
  })

  it('does not call Scryfall for a commander with no partner ability', async () => {
    expect(await fetchRandomPartner(null, 'Krenko, Mob Boss')).toBeNull()
    expect(sfGet).not.toHaveBeenCalled()
  })
})
