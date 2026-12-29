// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import FeedbackNudge from './FeedbackNudge'
import { ToastProvider, useToast } from './ToastContext'

vi.mock('./Auth', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('../lib/supabase', () => ({ sb: {} }))

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
})

it.each(['Share feedback', 'Dismiss', 'Not now'])('remembers the feedback choice from %s', label => {
  localStorage.setItem('av_feedback_nudge_force', '1')
  const open = vi.fn()
  render(<FeedbackNudge onOpenFeedback={open} />)
  fireEvent.click(screen.getByRole('button', { name: label }))
  expect(open).toHaveBeenCalledTimes(label === 'Share feedback' ? 1 : 0)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(localStorage.getItem('av_feedback_nudge_dismissed')).toBe('1')
  expect(localStorage.getItem('av_feedback_nudge_force')).toBeNull()
})

function RemoveCard({ onUndo, image }) {
  const { showToast } = useToast()
  return (
    <button onClick={() => showToast('Removed from deck', {
      undoCard: { name: 'Sol Ring', image },
      duration: 6500,
      actionLabel: 'Undo',
      onAction: onUndo,
    })}>Remove</button>
  )
}

it('keeps Undo available if the image fails and restores only when requested', () => {
  const onUndo = vi.fn()
  render(<ToastProvider><RemoveCard image="/ring.jpg" onUndo={onUndo} /></ToastProvider>)
  fireEvent.click(screen.getByText('Remove'))
  const status = screen.getByRole('status')
  expect(status.textContent).toContain('Sol Ring')
  expect(status.textContent).toContain('Removed from deck.')
  fireEvent.error(status.querySelector('img'))
  expect(status.querySelector('img')).toBeNull()
  fireEvent.click(screen.getByLabelText('Dismiss notification'))
  expect(onUndo).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Remove'))
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  expect(onUndo).toHaveBeenCalledOnce()
  expect(status.textContent).toBe('')
})

it('expires the card notice after the original undo window without an image', () => {
  vi.useFakeTimers()
  const onUndo = vi.fn()
  render(<ToastProvider><RemoveCard onUndo={onUndo} /></ToastProvider>)
  fireEvent.click(screen.getByText('Remove'))
  act(() => vi.advanceTimersByTime(6499))
  expect(screen.getByText('Undo')).toBeTruthy()
  act(() => vi.advanceTimersByTime(1))
  expect(screen.queryByText('Undo')).toBeNull()
  expect(onUndo).not.toHaveBeenCalled()
})

function StatusMessages({ reload }) {
  const { showToast, success, error } = useToast()
  return (
    <button onClick={() => {
      showToast('New version available', { duration: Infinity, tone: 'info', actionLabel: 'Reload', onAction: reload })
      success('Profile link copied')
      error('Could not save')
    }}>Notify</button>
  )
}

it('expires temporary messages while keeping a pending update actionable', () => {
  vi.useFakeTimers()
  const reload = vi.fn()
  render(<ToastProvider><StatusMessages reload={reload} /></ToastProvider>)
  fireEvent.click(screen.getByText('Notify'))
  expect(screen.getByText('Profile link copied.')).toBeTruthy()
  expect(screen.getByText('Could not save.')).toBeTruthy()
  act(() => vi.advanceTimersByTime(60000))
  expect(screen.queryByText('Profile link copied.')).toBeNull()
  expect(screen.queryByText('Could not save.')).toBeNull()
  expect(reload).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Reload'))
  expect(reload).toHaveBeenCalledOnce()
  expect(screen.getByRole('status').textContent).toBe('')
})
