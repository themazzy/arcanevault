// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { Capacitor } from '@capacitor/core'
import { isCurrentUserAdmin } from '../lib/admin'
import { CameraPreview } from '@capacitor-community/camera-preview'
import CardScanner from './CardScanner'
import { readCollector } from './collectorReader'
import { clearScanLog, getScanLog } from './scanLog'

vi.mock('@capacitor/core', async importOriginal => ({
  ...await importOriginal(), Capacitor: {
    isNativePlatform: vi.fn(() => true), getPlatform: vi.fn(() => 'android'),
    isPluginAvailable: vi.fn(() => true), nativePromise: vi.fn(async () => ({ text: '' })),
  },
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
vi.mock('../components/ToastContext', () => {
  const toast = { error: vi.fn() }
  return { useToast: () => toast }
})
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
afterEach(async () => {
  cleanup()
  // Native teardown waits for the pending start before stopping the camera.
  if (CameraPreview.start.mock.calls.length) {
    await waitFor(() => expect(CameraPreview.stop).toHaveBeenCalledOnce())
  }
  localStorage.clear()
  clearScanLog()
  Capacitor.isNativePlatform.mockReturnValue(true)
  Capacitor.getPlatform.mockReturnValue('android')
  Capacitor.isPluginAvailable.mockReturnValue(true)
  isCurrentUserAdmin.mockResolvedValue(true)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it.each(['original', 'learned', 'hybrid', 'dual'])('keeps the camera opened for %s through detector switches', async saved => {
  localStorage.setItem('scanner-mode:tester', saved)
  const { unmount } = render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledOnce())
  expect(CameraPreview.start).toHaveBeenCalledWith(expect.objectContaining({
    enableHighResolution: true, position: 'rear', tapFocus: true,
  }))
  const initial = await screen.findByLabelText(saved === 'dual' ? 'Dual AI' : new RegExp('^' + saved + '$', 'i'))
  expect(initial.checked).toBe(true)
  if (saved === 'dual') await screen.findByText('Collector reader ready')
  for (const label of ['Hybrid', 'Learned', 'Dual AI', 'Original', 'Hybrid', 'Original']) {
    const radio = await screen.findByLabelText(label)
    fireEvent.click(radio)
    expect(radio.checked).toBe(true)
  }
  expect(CameraPreview.start).toHaveBeenCalledOnce()
  expect(getUserMedia).not.toHaveBeenCalled()
  expect(stop).not.toHaveBeenCalled()
  expect(CameraPreview.stop).not.toHaveBeenCalled()
  unmount()
  await waitFor(() => expect(CameraPreview.stop).toHaveBeenCalledOnce())
})

it('uses the Android reader for the trial and real reads even when its plugin header is missing', async () => {
  Capacitor.isPluginAvailable.mockReturnValue(false)
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  const dual = await screen.findByLabelText('Dual AI')
  fireEvent.click(dual)
  await screen.findByText('Collector reader ready')
  expect(dual.checked).toBe(true)
  const [name, method, strip] = Capacitor.nativePromise.mock.calls[0]
  expect([name, method]).toEqual(['DeckloomCollector', 'read'])
  expect(strip.gray).toHaveLength(122880)
  expect(/^\/+$/.test(strip.gray)).toBe(true)
  expect(getScanLog().some(e => e.line.includes('advertised=false test=ready'))).toBe(true)
  Capacitor.nativePromise.mockResolvedValueOnce({ text: 'R 0292 DSK EN' })
  const result = await readCollector(new Uint8Array(480 * 192))
  expect(result.text).toBe('R 0292 DSK EN')
  expect(Capacitor.nativePromise).toHaveBeenCalledTimes(2)
})

it('stays in Dual AI when Android is missing the plugin and releases the local worker on switch', async () => {
  Capacitor.isPluginAvailable.mockReturnValue(false)
  Capacitor.nativePromise.mockRejectedValueOnce(new Error('unable to find plugin : DeckloomCollector'))
  const terminate = vi.fn()
  vi.stubGlobal('Worker', class {
    terminate = terminate
    postMessage(gray) {
      expect(gray).toHaveLength(480 * 192)
      queueMicrotask(() => this.onmessage({ data: { text: '' } }))
    }
  })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  const dual = await screen.findByLabelText('Dual AI')
  fireEvent.click(dual)
  await screen.findByText('Local reader ready')
  expect(dual.checked).toBe(true)
  expect(localStorage.getItem('scanner-mode:tester')).toBe('dual')
  expect(getScanLog().some(e => e.line.includes('local test=ready'))).toBe(true)
  fireEvent.click(screen.getByLabelText('Learned'))
  expect(terminate).toHaveBeenCalledOnce()
  expect(CameraPreview.start).toHaveBeenCalledOnce()
})

it('recovers when both readers fail and retries without restarting the camera', async () => {
  Capacitor.isPluginAvailable.mockReturnValue(false)
  Capacitor.nativePromise.mockRejectedValueOnce(new Error('unable to find plugin : DeckloomCollector'))
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  const dual = await screen.findByLabelText('Dual AI')
  fireEvent.click(dual)
  await screen.findByText(/local reader could not load/)
  expect(screen.getByLabelText('Original').checked).toBe(true)
  expect(getScanLog().some(e => e.line.includes('test=missing'))).toBe(true)
  expect(localStorage.getItem('scanner-mode:tester')).toBe('original')
  fireEvent.click(dual)
  await screen.findByText('Collector reader ready')
  expect(dual.checked).toBe(true)
  expect(CameraPreview.start).toHaveBeenCalledOnce()
  expect(CameraPreview.stop).not.toHaveBeenCalled()
})

it('keeps browser video and disables Dual AI outside the Android app', async () => {
  Capacitor.isNativePlatform.mockReturnValue(false)
  Capacitor.getPlatform.mockReturnValue('web')
  Capacitor.isPluginAvailable.mockReturnValue(false)
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  expect((await screen.findByLabelText('Dual AI')).disabled).toBe(true)
  expect(screen.getByLabelText('Original').checked).toBe(true)
  expect(screen.getByText(/needs the Android app/)).toBeTruthy()
  expect(getUserMedia).toHaveBeenCalledOnce()
  expect(CameraPreview.start).not.toHaveBeenCalled()
  expect(Capacitor.nativePromise).not.toHaveBeenCalled()
})

it('hides the engine picker and ignores a saved Dual AI preference without admin rights', async () => {
  isCurrentUserAdmin.mockResolvedValue(false)
  localStorage.setItem('scanner-mode:tester', 'dual')
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledOnce())
  expect(screen.queryByLabelText('Dual AI')).toBeNull()
  expect(screen.queryByText('Scanner engine (admin)')).toBeNull()
  expect(Capacitor.nativePromise).not.toHaveBeenCalled()
})
