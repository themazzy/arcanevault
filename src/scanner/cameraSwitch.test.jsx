// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { Capacitor } from '@capacitor/core'
import { isCurrentUserAdmin } from '../lib/admin'
import { CameraPreview } from '@capacitor-community/camera-preview'
import CardScanner from './CardScanner'

vi.mock('@capacitor/core', async importOriginal => ({
  ...await importOriginal(), Capacitor: { isNativePlatform: () => true, isPluginAvailable: vi.fn(() => true) },
}))
vi.mock('@capacitor-community/camera-preview', () => ({
  CameraPreview: {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    isCameraStarted: async () => ({ value: true }),
    getSupportedFlashModes: async () => ({ result: [] }),
  },
}))
vi.mock('../components/Auth', () => ({ useAuth: () => ({ user: { id: 'tester' } }) }))
vi.mock('../components/SettingsContext', () => ({ useSettings: () => ({}) }))
vi.mock('../components/ToastContext', () => ({ useToast: () => () => {} }))
vi.mock('../components/bottomBarClearance', () => ({ useBottomBarClearance() {}, SCANNER_BAR_HEIGHT: 40 }))
vi.mock('../lib/admin', () => ({ isCurrentUserAdmin: vi.fn(async () => true) }))
vi.mock('./DatabaseService', () => ({ databaseService: {
  status: { phase: 'ready' }, cardCount: 111107,
  init: async () => {}, waitUntilFullyLoaded: async () => {},
} }))

const stop = vi.fn()
const getUserMedia = vi.fn(async () => ({
  getVideoTracks: () => [], getTracks: () => [{ stop }],
}))
beforeEach(() => {
  localStorage.setItem('arcanevault_scanner_autoscan', '0')
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  Capacitor.isPluginAvailable.mockReturnValue(true)
  isCurrentUserAdmin.mockResolvedValue(true)
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it.each(['original', 'learned', 'hybrid', 'dual'])('keeps the camera opened for %s through detector switches', async saved => {
  localStorage.setItem('scanner-mode:tester', saved)
  const { unmount } = render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  const video = saved !== 'original'
  await waitFor(() => expect(video ? getUserMedia : CameraPreview.start).toHaveBeenCalledOnce())
  for (const label of ['Hybrid', 'Learned', 'Dual AI', 'Original', 'Hybrid', 'Original']) {
    const radio = await screen.findByLabelText(label)
    fireEvent.click(radio)
    expect(radio.checked).toBe(true)
  }
  expect(CameraPreview.start).toHaveBeenCalledTimes(video ? 0 : 1)
  expect(getUserMedia).toHaveBeenCalledTimes(video ? 1 : 0)
  expect(stop).not.toHaveBeenCalled()
  expect(CameraPreview.stop).not.toHaveBeenCalled()
  unmount()
  await waitFor(() => expect(video ? stop : CameraPreview.stop).toHaveBeenCalledOnce())
})

it('disables Dual AI on an older Android build', async () => {
  Capacitor.isPluginAvailable.mockReturnValue(false)
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  expect((await screen.findByLabelText('Dual AI')).disabled).toBe(true)
  expect(screen.getByLabelText('Original').checked).toBe(true)
  expect(screen.getByText(/requires the updated Android APK/)).toBeTruthy()
})

it('hides the engine picker and ignores a saved Dual AI preference without admin rights', async () => {
  isCurrentUserAdmin.mockResolvedValue(false)
  localStorage.setItem('scanner-mode:tester', 'dual')
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledOnce())
  expect(screen.queryByLabelText('Dual AI')).toBeNull()
  expect(screen.queryByText('Scanner engine (admin)')).toBeNull()
})
