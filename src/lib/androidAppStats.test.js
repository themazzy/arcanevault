import { describe, expect, it, vi } from 'vitest'

vi.mock('./supabase', () => ({ sb: { rpc: vi.fn(() => Promise.resolve({ error: null })) } }))

const { shouldReportAppOpen } = await import('./androidAppStats')

describe('shouldReportAppOpen', () => {
  const seen = JSON.stringify({ userId: 'u1', build: 930, day: '2027-01-02' })
  it('reports once a day per account and build', () => {
    expect(shouldReportAppOpen(null, 'u1', 930, '2027-01-02')).toBe(true)
    expect(shouldReportAppOpen(seen, 'u1', 930, '2027-01-02')).toBe(false)
    expect(shouldReportAppOpen(seen, 'u1', 930, '2027-01-03')).toBe(true)
    expect(shouldReportAppOpen(seen, 'u1', 931, '2027-01-02')).toBe(true)
    expect(shouldReportAppOpen(seen, 'u2', 930, '2027-01-02')).toBe(true)
  })
  it('never reports without an account or a real build', () => {
    expect(shouldReportAppOpen(null, null, 930, '2027-01-02')).toBe(false)
    expect(shouldReportAppOpen(null, 'u1', NaN, '2027-01-02')).toBe(false)
    expect(shouldReportAppOpen(null, 'u1', 0, '2027-01-02')).toBe(false)
  })
  it('treats junk as not reported', () => {
    expect(shouldReportAppOpen('{', 'u1', 930, '2027-01-02')).toBe(true)
  })
})
