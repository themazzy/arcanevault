import { describe, expect, it } from 'vitest'
import { pairedDeckVisibility, withNewDeckVisibility } from './newDeckVisibility'

const meta = row => JSON.parse(row.description)

describe('withNewDeckVisibility', () => {
  it('leaves every row alone while the setting is off', () => {
    const row = { name: 'X', type: 'builder_deck', description: '{"format":"commander"}' }
    expect(withNewDeckVisibility(row, false)).toBe(row)
    expect(withNewDeckVisibility(row, undefined)).toBe(row)
  })

  it('makes a new builder deck public and keeps its other meta', () => {
    const row = { name: 'X', type: 'builder_deck', description: '{"format":"commander"}' }
    expect(meta(withNewDeckVisibility(row, true))).toEqual({ format: 'commander', is_public: true })
  })

  it('makes a new collection deck public even when it has no description yet', () => {
    const row = { name: 'X', type: 'deck', user_id: 'u' }
    const out = withNewDeckVisibility(row, true)
    expect(meta(out)).toEqual({ is_public: true })
    expect(out.user_id).toBe('u')
  })

  it('overrides the private flag a copy is stamped with', () => {
    const row = { type: 'builder_deck', description: '{"is_public":false,"format":"modern"}' }
    expect(meta(withNewDeckVisibility(row, true))).toEqual({ is_public: true, format: 'modern' })
  })

  it('accepts a meta object as the description', () => {
    expect(meta(withNewDeckVisibility({ type: 'deck', description: { format: 'pauper' } }, true)))
      .toEqual({ format: 'pauper', is_public: true })
  })

  it('never touches binders, wishlists or group containers', () => {
    for (const type of ['binder', 'list']) {
      const row = { type, name: 'X' }
      expect(withNewDeckVisibility(row, true)).toBe(row)
    }
    const group = { type: 'deck', description: '{"isGroup":true,"sort_order":0}' }
    expect(withNewDeckVisibility(group, true)).toBe(group)
  })

  it('leaves a description that is not a JSON object as it is', () => {
    const row = { type: 'deck', description: 'old free text' }
    expect(withNewDeckVisibility(row, true)).toBe(row)
  })
})

describe('pairedDeckVisibility', () => {
  it('copies a public partner, in either stored form', () => {
    expect(pairedDeckVisibility({ is_public: true })).toEqual({ is_public: true })
    expect(pairedDeckVisibility({ is_public: 'true' })).toEqual({ is_public: true })
  })

  it('adds nothing for a private or missing partner', () => {
    expect(pairedDeckVisibility({ is_public: false })).toEqual({})
    expect(pairedDeckVisibility({})).toEqual({})
    expect(pairedDeckVisibility(null)).toEqual({})
  })
})
