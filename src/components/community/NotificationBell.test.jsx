// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import * as api from '../../lib/community'
import NotificationBell from './NotificationBell'

vi.mock('../Auth', () => ({ useAuth: () => ({ user: { id: 'owner' } }) }))
vi.mock('../SettingsContext', () => ({ useSettings: () => ({ nickname: 'Player' }) }))
vi.mock('../../lib/community', () => ({
  getMyNotifications: vi.fn(),
  getUnreadNotificationCount: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  clearNotifications: vi.fn(),
  deleteNotification: vi.fn(),
}))

function Location() {
  return <output>{useLocation().pathname}</output>
}

function openInbox() {
  render(<MemoryRouter><NotificationBell /><Location /></MemoryRouter>)
  const bell = screen.getByRole('button', { name: 'Notifications' })
  fireEvent.click(bell)
  return bell
}

describe('NotificationBell', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    const now = new Date()
    const yesterday = new Date(now)
    yesterday.setDate(now.getDate() - 1)
    api.getUnreadNotificationCount.mockResolvedValue(0)
    api.markAllNotificationsRead.mockResolvedValue()
    api.getMyNotifications.mockResolvedValue([
      { id: 'a', type: 'announcement', milestone_id: 'announce:commander-brackets-tune-up', created_at: now.toISOString(), read: false },
      { id: 'b', type: 'milestone', milestone_id: 'collector', created_at: now.toISOString(), read: true },
      { id: 'c', type: 'follow', actor_name: 'Ada', created_at: yesterday.toISOString(), read: true },
    ])
  })
  afterEach(cleanup)

  it('groups local days, marks loaded rows read even before a badge poll, and links to Builder', async () => {
    openInbox()
    await screen.findByText('Today')
    expect(screen.getByText('Yesterday')).toBeTruthy()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getAllByLabelText('Unread')).toHaveLength(1)
    expect(api.markAllNotificationsRead).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByText('Commander Brackets and Tune Up'))
    expect(screen.getByText('/builder')).toBeTruthy()
  })

  it('dismisses only the selected entry and requires confirmation to clear the rest', async () => {
    openInbox()
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss Collector' }))
    await waitFor(() => expect(screen.queryByText('Collector')).toBeNull())
    expect(api.deleteNotification).toHaveBeenCalledWith('owner', 'b')
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    fireEvent.click(screen.getByText('Clear all'))
    expect(api.clearNotifications).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Confirm clear'))
    await screen.findByText('No notifications')
    expect(api.clearNotifications).toHaveBeenCalledWith('owner')
  })

  it('keeps a failed dismissal visible and resets confirmation on Escape', async () => {
    api.deleteNotification.mockRejectedValueOnce(new Error('offline'))
    const bell = openInbox()
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss Collector' }))
    await screen.findByRole('alert')
    expect(screen.getByText('Collector')).toBeTruthy()
    fireEvent.click(screen.getByText('Clear all'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.activeElement).toBe(bell)
    fireEvent.click(bell)
    await screen.findByText('Clear all')
    expect(api.clearNotifications).not.toHaveBeenCalled()
  })

  it('does not mark anything read after a failed load', async () => {
    api.getMyNotifications.mockRejectedValueOnce(new Error('offline'))
    openInbox()
    await screen.findByRole('alert')
    expect(api.markAllNotificationsRead).not.toHaveBeenCalled()
  })
})
