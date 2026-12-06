import { describe, it, expect } from 'vitest'
import { SYNTAX_SECTIONS, SYNTAX_BASICS, sectionsForContext, filterSections } from './searchSyntaxGuide'
import { parseSearchQuery, hasSearchSyntax, COLLECTION_ONLY_KEYWORDS } from './searchSyntax'

const allEntries = SYNTAX_SECTIONS.flatMap(s => s.entries)

describe('search syntax guide', () => {
  it('only advertises local keywords the owned-card filter can answer', () => {
    for (const e of allEntries.filter(x => x.local)) {
      for (const ex of e.examples) {
        const parsed = parseSearchQuery(ex.q)
        expect({ q: ex.q, ignored: parsed.ignored, errors: parsed.errors }).toEqual({ q: ex.q, ignored: [], errors: [] })
        expect(parsed.predicate, ex.q).not.toBeNull()
      }
    }
  })

  it('every example is recognised as syntax, so it is never name-searched', () => {
    for (const e of allEntries) {
      for (const ex of e.examples) expect(hasSearchSyntax(ex.q), ex.q).toBe(true)
    }
    for (const ex of SYNTAX_BASICS) expect(hasSearchSyntax(ex.q), ex.q).toBe(true)
  })

  it('keeps collection-only keywords out of the Scryfall reference', () => {
    const scryfallText = JSON.stringify(sectionsForContext('scryfall'))
    for (const k of COLLECTION_ONLY_KEYWORDS) expect(scryfallText).not.toContain(`"${k}:`)
    expect(sectionsForContext('scryfall').some(s => s.id === 'collection')).toBe(false)
    expect(sectionsForContext('collection').some(s => s.id === 'collection')).toBe(true)
    expect(sectionsForContext('collection').flatMap(s => s.entries).every(e => e.local)).toBe(true)
  })

  it('filters by keyword, description or example', () => {
    const sections = sectionsForContext('scryfall')
    expect(filterSections(sections, 'shockland').flatMap(s => s.entries)).toHaveLength(1)
    expect(filterSections(sections, '')).toBe(sections)
    expect(filterSections(sections, 'zzzz')).toEqual([])
  })
})
