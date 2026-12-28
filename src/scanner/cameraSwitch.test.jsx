// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { Capacitor } from '@capacitor/core'
import { App } from '@capacitor/app'
import { isCurrentUserAdmin } from '../lib/admin'
import { CameraPreview } from '@capacitor-community/camera-preview'
import CardScanner from './CardScanner'
import { readCollector } from './collectorReader'
import { visionClient } from './visionClient'
import { clearScanLog, getScanLog } from './scanLog'

vi.mock('@capacitor/app', () => ({ App: {
  getInfo: vi.fn(async () => ({ id: 'com.arcanevault.app', version: '1.0', build: '894' })),
} }))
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
    await waitFor(() => expect(CameraPreview.stop).toHaveBeenCalledTimes(CameraPreview.start.mock.calls.length))
  }
  localStorage.clear()
  clearScanLog()
  Capacitor.nativePromise.mockReset()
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
  const [name, method, strip] = Capacitor.nativePromise.mock.calls.find(([id]) => id === 'DeckloomCollector')
  expect([name, method]).toEqual(['DeckloomCollector', 'read'])
  expect(strip.gray).toHaveLength(122880)
  expect(/^\/+$/.test(strip.gray)).toBe(true)
  expect(getScanLog().some(e => e.line.includes('advertised=false test=ready'))).toBe(true)
  Capacitor.nativePromise.mockResolvedValueOnce({ text: 'R 0292 DSK EN' })
  const result = await readCollector(new Uint8Array(480 * 192))
  expect(result.text).toBe('R 0292 DSK EN')
  expect(Capacitor.nativePromise.mock.calls.filter(([id]) => id === 'DeckloomCollector')).toHaveLength(2)
})

it('stays in Dual AI when Android is missing the plugin and releases the local worker on switch', async () => {
  Capacitor.isPluginAvailable.mockReturnValue(false)
  Capacitor.nativePromise.mockResolvedValueOnce({ version: 0 }).mockRejectedValueOnce(new Error('unable to find plugin : DeckloomCollector'))
  const terminate = vi.fn()
  vi.stubGlobal('Worker', class {
    terminate = terminate
    postMessage({ id, gray }) {
      expect(gray).toHaveLength(480 * 192)
      queueMicrotask(() => this.onmessage({ data: { id, text: '' } }))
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
  Capacitor.nativePromise.mockResolvedValueOnce({ version: 0 }).mockRejectedValueOnce(new Error('unable to find plugin : DeckloomCollector'))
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

it('opens saved CameraX directly, keeps Dual OCR ready, and waits for release before Original', async () => {
  localStorage.setItem('scanner-mode:tester', 'camerax')
  let release
  const closing = new Promise(resolve => { release = resolve })
  Capacitor.nativePromise.mockImplementation(async (id, method) => {
    if (id === 'DeckloomCollector') return { text: '' }
    if (method === 'capabilities') return { version: 1 }
    if (method === 'probe') return { id: 1, width: 256, height: 554 }
    if (method === 'stop') return closing
    return {}
  })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await screen.findByText('Collector reader ready')
  expect(screen.getByLabelText('CameraX + Dual AI').checked).toBe(true)
  await waitFor(() => expect(getScanLog().some(e => e.line.includes('analysis ready'))).toBe(true))
  expect(CameraPreview.start).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText('Dual AI'))
  await waitFor(() => expect(Capacitor.nativePromise).toHaveBeenCalledWith('DeckloomCamera', 'stop', {}))
  expect(CameraPreview.start).not.toHaveBeenCalled()
  release()
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledOnce())
  expect(screen.getByText('Collector reader ready')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Original'))
  expect(CameraPreview.start).toHaveBeenCalledOnce()
})

it('restores Original if CameraX binding fails and never runs two previews', async () => {
  Capacitor.nativePromise.mockImplementation(async (id, method) => {
    if (id === 'DeckloomCollector') return { text: '' }
    if (method === 'capabilities') return { version: 1 }
    if (method === 'start') {
      expect(CameraPreview.stop).toHaveBeenCalledOnce()
      throw new Error('bind failed')
    }
    return {}
  })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  fireEvent.click(await screen.findByLabelText('CameraX + Dual AI'))
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledTimes(2))
  expect(screen.getByLabelText('Original').checked).toBe(true)
  expect(getScanLog().some(e => e.line.includes('bind failed'))).toBe(true)
})

it('keeps old Android APKs on Original even with a persisted CameraX selection', async () => {
  App.getInfo.mockResolvedValueOnce({ id: 'com.arcanevault.app', version: '1.0', build: '1' })
  localStorage.setItem('scanner-mode:tester', 'camerax')
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  expect((await screen.findByLabelText('CameraX + Dual AI')).disabled).toBe(true)
  expect(await screen.findByText(/Android build 1 · CameraX requires Android build 894/)).toBeTruthy()
  expect(screen.getByLabelText('Original').checked).toBe(true)
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledOnce())
})

it('routes the clearer CameraX crop into the existing artwork and text pipeline', async () => {
  localStorage.setItem('arcanevault_scanner_autoscan', '1')
  localStorage.setItem('scanner-mode:tester', 'camerax')
  let id = 0
  const corners = [{ x: 50, y: 170 }, { x: 200, y: 170 }, { x: 200, y: 380 }, { x: 50, y: 380 }]
  Capacitor.nativePromise.mockImplementation(async (name, method, params) => {
    if (name === 'DeckloomCollector') return { text: '' }
    if (method === 'capabilities') return { version: 1 }
    if (method === 'probe') {
      id++
      const hit = id === 2 || id === 3
      return { id, width: 256, height: 554, corners: hit ? corners : null,
        thumb: [80, 110], quality: id === 2 ? 26 : 8, support: 89, clipped: 0 }
    }
    if (method === 'card') return { id: params.id, value: 'QQ==' }
    return {}
  })
  const image = { width: 640, height: 896 }
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ ...image, close: vi.fn() })))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(), getImageData: () => image,
  })
  const warp = vi.spyOn(visionClient, 'loadWarped').mockResolvedValue({
    ok: false, strip: new Uint8Array(480 * 192),
  })
  render(<CardScanner />)
  await waitFor(() => expect(warp).toHaveBeenCalledOnce())
  expect(Capacitor.nativePromise).toHaveBeenCalledWith('DeckloomCamera', 'card', { id: 2, read: true })
  expect(warp).toHaveBeenCalledWith(image, [
    { x: 0, y: 0 }, { x: 640, y: 0 }, { x: 640, y: 896 }, { x: 0, y: 896 },
  ], true, false)
  expect(Capacitor.nativePromise.mock.calls.filter(([name]) => name === 'DeckloomCollector')).toHaveLength(2)
  expect(CameraPreview.start).not.toHaveBeenCalled()
})

it('releases the failed legacy fragment and retries once when the lens is busy', async () => {
  CameraPreview.start.mockRejectedValueOnce({ code: 'CAMERA_BUSY' })
  render(<CardScanner />)
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledTimes(2))
  expect(CameraPreview.stop).toHaveBeenCalledOnce()
  expect(getScanLog().some(e => e.line.includes('rear camera busy'))).toBe(true)
})

it('distinguishes a missing plugin on build 894 and allows a live bridge retry', async () => {
  Capacitor.isPluginAvailable.mockReturnValue(false)
  Capacitor.nativePromise
    .mockRejectedValueOnce(new Error('Unable to find plugin : DeckloomCamera'))
    .mockResolvedValueOnce({ version: 1 })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await screen.findByText(/Android build 894 · Android couldn’t find the CameraX plugin/)
  expect(screen.getByLabelText('CameraX + Dual AI').disabled).toBe(true)
  fireEvent.click(screen.getByText('Check again'))
  await screen.findByText(/Android build 894 · CameraX ready/)
  expect(screen.getByLabelText('CameraX + Dual AI').disabled).toBe(false)
  expect(screen.getByLabelText('Original').checked).toBe(true)
  expect(CameraPreview.start).toHaveBeenCalledOnce()
  const logs = getScanLog().map(entry => entry.line).join('\n')
  expect(logs).toContain('[android] com.arcanevault.app version=1.0 build=894')
  expect(logs).toContain('[cameraX] advertised=false test=missing')
  await waitFor(() => expect(getScanLog().some(e => e.line.includes('[cameraX] advertised=false test=ready'))).toBe(true))
})
