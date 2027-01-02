import { describe, expect, it } from 'vitest'
import { isUpdateAvailable, isUpdateSnoozed, needsUninstallFirst, parseLatest } from './androidUpdate'

describe('parseLatest', () => {
  it('accepts our own download host only', () => {
    expect(parseLatest({ build: 930, url: 'https://download.deckloom.app/DeckLoom.apk' }))
      .toEqual({ build: 930, url: 'https://download.deckloom.app/DeckLoom.apk' })
    expect(parseLatest({ build: 930, url: 'https://evil.example/DeckLoom.apk' })).toBeNull()
    expect(parseLatest({ build: 930, url: 'https://download.deckloom.app.evil.example/x.apk' })).toBeNull()
  })
  it('rejects a missing or nonsense build', () => {
    expect(parseLatest({ url: 'https://download.deckloom.app/DeckLoom.apk' })).toBeNull()
    expect(parseLatest({ build: 'x', url: 'https://download.deckloom.app/DeckLoom.apk' })).toBeNull()
    expect(parseLatest(null)).toBeNull()
  })
})

describe('isUpdateAvailable', () => {
  const latest = { build: 930, url: 'https://download.deckloom.app/DeckLoom.apk' }
  it('is true only for an older installed build', () => {
    expect(isUpdateAvailable(929, latest)).toBe(true)
    expect(isUpdateAvailable('929', latest)).toBe(true)
    expect(isUpdateAvailable(930, latest)).toBe(false)
    // A branch build newer than the published one is not "outdated".
    expect(isUpdateAvailable(931, latest)).toBe(false)
  })
  it('is false when either side is unknown', () => {
    expect(isUpdateAvailable(null, latest)).toBe(false)
    expect(isUpdateAvailable(929, null)).toBe(false)
  })
})

describe('isUpdateSnoozed', () => {
  const latest = { build: 930 }
  const now = 1_000_000
  it('holds for the dismissed build until it expires', () => {
    const raw = JSON.stringify({ build: 930, until: now + 10 })
    expect(isUpdateSnoozed(latest, raw, now)).toBe(true)
    expect(isUpdateSnoozed(latest, raw, now + 11)).toBe(false)
  })
  it('a newer build shows again at once', () => {
    expect(isUpdateSnoozed({ build: 931 }, JSON.stringify({ build: 930, until: now + 10 }), now)).toBe(false)
  })
  it('ignores junk', () => {
    expect(isUpdateSnoozed(latest, '{', now)).toBe(false)
    expect(isUpdateSnoozed(latest, null, now)).toBe(false)
  })
})

it('builds before the shared signing key need an uninstall first', () => {
  expect(needsUninstallFirst(917)).toBe(true)
  expect(needsUninstallFirst(918)).toBe(false)
  expect(needsUninstallFirst(null)).toBe(false)
})
