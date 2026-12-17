// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { sb } from '../lib/supabase'
import { fetchRecentMoves } from '../lib/priceAlerts'
import { notifyPriceAlerts } from '../lib/nativeNotifications'
import { rememberBackgroundPriceKeys, syncBackgroundAlerts } from '../lib/backgroundAlerts'
import PriceAlertWatcher from './PriceAlertWatcher'

vi.mock('./Auth', () => ({ useAuth: () => ({ user: { id: 'owner' } }) }))
vi.mock('./SettingsContext', () => ({ useSettings: () => ({ price_source: 'cardmarket_trend' }) }))
vi.mock('../lib/nativeAuth', () => ({ isNativeApp: () => true }))
vi.mock('../lib/pushNotifications', () => ({ pushActiveOnDevice: () => false }))
vi.mock('../lib/nativeNotifications', () => ({ notifyPriceAlerts: vi.fn() }))
vi.mock('../lib/db', () => ({
  getLocalCards: async () => [{ scryfall_id: 'card', name: "Kiora's Follower", qty: 1 }],
  getLocalCardPriceRowsByIds: async () => [],
}))
vi.mock('../lib/supabase', () => ({ sb: { from: vi.fn(), rpc: vi.fn() } }))
vi.mock('../lib/backgroundAlerts', () => ({
  rememberBackgroundPriceKeys: vi.fn(), syncBackgroundAlerts: vi.fn(), clearBackgroundAlerts: vi.fn(),
}))
vi.mock('../lib/priceAlerts', async importOriginal => ({
  ...await importOriginal(), fetchRecentMoves: vi.fn(),
}))

const first = 'price:card:2026-12-15:normal'
const next = 'price:card:2026-12-16:normal'
const move = { scryfall_id: 'card', currency: 'eur', finish: 'normal', delta: 1.25, pct: 255 }

describe('price alert delivery', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetAllMocks()
    sb.rpc.mockResolvedValue({ data: [first] })
    syncBackgroundAlerts.mockResolvedValue([])
    rememberBackgroundPriceKeys.mockResolvedValue()
    fetchRecentMoves.mockResolvedValue([
      { ...move, move_date: '2026-12-15' }, { ...move, move_date: '2026-12-16' },
    ])
  })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  async function check(inserted) {
    const select = vi.fn().mockResolvedValue({ data: inserted.map(milestone_id => ({ milestone_id })) })
    const upsert = vi.fn(() => ({ select }))
    sb.from.mockReturnValue({ upsert })
    render(<PriceAlertWatcher />)
    await vi.advanceTimersByTimeAsync(6000)
    expect(upsert.mock.calls[0][0].map(row => row.milestone_id)).toEqual([first, next])
    expect(select).toHaveBeenCalledWith('milestone_id')
  }

  it('only buzzes for the new day and mirrors both keys to the runner', async () => {
    await check([next])
    expect(sb.rpc).toHaveBeenCalledWith('get_my_price_alert_keys')
    expect(syncBackgroundAlerts).toHaveBeenCalledWith(expect.objectContaining({ seenKeys: [first] }))
    expect(rememberBackgroundPriceKeys).toHaveBeenCalledWith([next])
    expect(notifyPriceAlerts.mock.calls[0][0].map(a => a.key)).toEqual([next])
  })

  it('stays quiet when another device already recorded both moves', async () => {
    sb.rpc.mockResolvedValue({ data: [] })
    await check([])
    expect(notifyPriceAlerts).not.toHaveBeenCalled()
  })

  it('does not repeat a new inbox row the runner already announced', async () => {
    syncBackgroundAlerts.mockResolvedValue([next])
    await check([next])
    expect(notifyPriceAlerts).not.toHaveBeenCalled()
  })
})
