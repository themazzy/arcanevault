import { describe, expect, it } from 'vitest'
import { pruneSkippedBinders, readSkippedBinders, skippedBindersKey, writeSkippedBinders } from './assistantBinders'

function memoryStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    map,
  }
}

describe('skipped binders', () => {
  it('round-trips per account', () => {
    const storage = memoryStorage()
    writeSkippedBinders('u1', new Set(['b2', 'b1']), storage)
    expect([...readSkippedBinders('u1', storage)]).toEqual(['b1', 'b2'])
    expect(readSkippedBinders('u2', storage).size).toBe(0)
  })

  it('clears the key when nothing is skipped', () => {
    const storage = memoryStorage()
    writeSkippedBinders('u1', new Set(['b1']), storage)
    writeSkippedBinders('u1', new Set(), storage)
    expect(storage.map.has(skippedBindersKey('u1'))).toBe(false)
  })

  it('reads malformed storage as nothing skipped', () => {
    const storage = memoryStorage()
    storage.setItem(skippedBindersKey('u1'), '{not json')
    expect(readSkippedBinders('u1', storage).size).toBe(0)
    storage.setItem(skippedBindersKey('u1'), '{"a":1}')
    expect(readSkippedBinders('u1', storage).size).toBe(0)
  })

  it('prunes binders that no longer exist', () => {
    const folders = [{ id: 'b1', type: 'binder' }, { id: 'd1', type: 'deck' }]
    expect([...pruneSkippedBinders(new Set(['b1', 'gone', 'd1']), folders)]).toEqual(['b1'])
  })
})
