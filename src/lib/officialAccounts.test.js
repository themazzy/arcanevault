import { describe, expect, it, vi } from 'vitest'

vi.mock('./supabase', () => ({ sb: {} }))

const { toOfficialLabelMap } = await import('./officialAccounts')

describe('toOfficialLabelMap', () => {
  it('maps each official user id to its badge label', () => {
    const map = toOfficialLabelMap([{ user_id: 'a', label: 'Deckloom' }, { user_id: 'b', label: '' }])
    expect(map.get('a')).toBe('Deckloom')
    expect(map.get('b')).toBe('Deckloom')
  })

  it('ignores rows without a user and tolerates no data', () => {
    expect(toOfficialLabelMap([{ label: 'X' }]).size).toBe(0)
    expect(toOfficialLabelMap(null).size).toBe(0)
  })
})
