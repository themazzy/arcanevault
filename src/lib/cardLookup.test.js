import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('./cardSearch', () => ({ searchCardNames: vi.fn() }))
vi.mock('./scryfall', () => ({ sfGetOrStatus: vi.fn() }))

import { fetchAutocomplete, buildLookupQuery, hasLookupFilters, fetchLookupPage } from './cardLookup'
import { searchCardNames } from './cardSearch'
import { sfGetOrStatus } from './scryfall'

const EMPTY_FILTERS = {
  foil: 'all', colors: [], colorMode: 'identity', rarity: [], typeLine: [],
  oracleText: '', artist: '', sets: [], formats: [],
  cmcOp: 'any', cmcMin: '', cmcMax: '',
  powerOp: 'any', powerVal: '', toughOp: 'any', toughVal: '',
  colorCountMin: 0, colorCountMax: 5,
}

describe('buildLookupQuery', () => {
  it('anchors free-text search to the name field, not a bare term', () => {
    const q = buildLookupQuery('void', EMPTY_FILTERS)
    expect(q).toBe('name:"void"')
  })

  it('strips embedded quotes from the search text', () => {
    const q = buildLookupQuery('"void"', EMPTY_FILTERS)
    expect(q).toBe('name:"void"')
  })

  it('still combines the name term with other filters', () => {
    const q = buildLookupQuery('crush', { ...EMPTY_FILTERS, rarity: ['mythic'], sets: ['who'] })
    expect(q).toBe('name:"crush" rarity:mythic set:who')
  })

  it('omits the name term entirely when search is empty', () => {
    const q = buildLookupQuery('', { ...EMPTY_FILTERS, rarity: ['rare'] })
    expect(q).toBe('rarity:rare')
  })
})

describe('buildLookupQuery with Scryfall syntax', () => {
  it('sends syntax verbatim instead of anchoring it to name:', () => {
    expect(buildLookupQuery('t:goblin c:r mv<=2', EMPTY_FILTERS)).toBe('t:goblin c:r mv<=2')
  })

  it('parenthesises an or-query before ANDing panel filters', () => {
    const q = buildLookupQuery('t:elf or t:goblin', { ...EMPTY_FILTERS, rarity: ['rare'] })
    expect(q).toBe('(t:elf or t:goblin) rarity:rare')
  })

  it('keeps a plain name with a colon on the name path', () => {
    expect(buildLookupQuery('Circle of Protection: Red', EMPTY_FILTERS)).toBe('name:"Circle of Protection: Red"')
  })
})

describe('hasLookupFilters', () => {
  it('is false when every filter is at its default', () => {
    expect(hasLookupFilters(EMPTY_FILTERS)).toBe(false)
  })

  it('is true when any filter is set', () => {
    expect(hasLookupFilters({ ...EMPTY_FILTERS, rarity: ['rare'] })).toBe(true)
  })
})

describe('fetchAutocomplete', () => {
  beforeEach(() => { searchCardNames.mockReset() })
  afterEach(() => { vi.restoreAllMocks() })

  // The dropdown is name-anchored + exact-match-first by construction now:
  // searchCardNames ranks exact → prefix → fuzzy server-side (and its Scryfall
  // fallback applies sortByNameRelevance), so "Void" can't be crowded out of
  // the capped list by oracle-text-only matches.
  it('delegates to searchCardNames with the trimmed term and the 9-entry cap', async () => {
    searchCardNames.mockResolvedValueOnce([{ id: 'exact', name: 'Void' }])
    const result = await fetchAutocomplete('  void ')
    expect(searchCardNames).toHaveBeenCalledWith('void', { limit: 9 })
    expect(result[0].name).toBe('Void')
  })

  it('returns [] without searching for a blank query', async () => {
    const result = await fetchAutocomplete('   ')
    expect(result).toEqual([])
    expect(searchCardNames).not.toHaveBeenCalled()
  })
})

describe('fetchLookupPage', () => {
  beforeEach(() => { sfGetOrStatus.mockReset() })

  it('returns a page with warnings', async () => {
    sfGetOrStatus.mockResolvedValue({ ok: true, status: 200, json: {
      data: [{ id: 'a' }], next_page: 'next', total_cards: 300, warnings: ['Invalid expression "xx:yy" was ignored.'],
    } })
    expect(await fetchLookupPage('u')).toEqual({
      data: [{ id: 'a' }], nextPage: 'next', total: 300, warnings: ['Invalid expression "xx:yy" was ignored.'], error: null,
    })
  })

  it('treats 404 as no results, not an error', async () => {
    sfGetOrStatus.mockResolvedValue({ ok: false, status: 404, json: { details: 'Your query didn’t match any cards.' } })
    const r = await fetchLookupPage('u')
    expect(r.data).toEqual([])
    expect(r.error).toBeNull()
  })

  it('surfaces Scryfall\'s reason for a rejected query', async () => {
    sfGetOrStatus.mockResolvedValue({ ok: false, status: 400, json: { details: 'All of your terms were ignored.' } })
    expect((await fetchLookupPage('u')).error).toBe('All of your terms were ignored.')
  })

  it('reports an unanswered request separately', async () => {
    sfGetOrStatus.mockResolvedValue({ ok: false, status: 0 })
    expect((await fetchLookupPage('u')).error).toMatch(/did not answer/)
  })
})
