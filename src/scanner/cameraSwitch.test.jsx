// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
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
  lookupCollector: vi.fn(() => null),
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

it('drops to Original when both readers fail and retries without restarting the camera', async () => {
  Capacitor.isPluginAvailable.mockReturnValue(false)
  let collector = 'missing'
  Capacitor.nativePromise.mockImplementation(async (id, method) => {
    if (id === 'DeckloomCollector') {
      if (collector === 'missing') throw new Error('unable to find plugin : DeckloomCollector')
      return { text: '' }
    }
    if (method === 'capabilities') return { version: 0 }
    return {}
  })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await screen.findByText(/local reader could not load/)
  expect(screen.getByLabelText('Automatic (Original)').checked).toBe(true)
  expect(getScanLog().some(e => e.line.includes('test=missing'))).toBe(true)
  expect(getScanLog().some(e => e.line.includes('[reader] unavailable'))).toBe(true)
  collector = 'ready'
  const dual = screen.getByLabelText('Dual AI')
  fireEvent.click(dual)
  await screen.findByText('Collector reader ready')
  expect(dual.checked).toBe(true)
  expect(localStorage.getItem('scanner-mode:tester')).toBe('dual')
  expect(CameraPreview.start).toHaveBeenCalledOnce()
  expect(CameraPreview.stop).not.toHaveBeenCalled()
})

it('runs Dual AI on browser video with the local reader outside the Android app', async () => {
  Capacitor.isNativePlatform.mockReturnValue(false)
  Capacitor.getPlatform.mockReturnValue('web')
  Capacitor.isPluginAvailable.mockReturnValue(false)
  vi.stubGlobal('Worker', class {
    terminate() {}
    postMessage({ id }) { queueMicrotask(() => this.onmessage({ data: { id, text: '' } })) }
  })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await screen.findByText('Local reader ready')
  expect(screen.getByLabelText('Automatic (Dual AI)').checked).toBe(true)
  expect(screen.getByLabelText('CameraX + Dual AI').disabled).toBe(true)
  expect(getUserMedia).toHaveBeenCalledOnce()
  expect(getUserMedia).toHaveBeenCalledWith({ video: expect.objectContaining({ facingMode: { ideal: 'environment' } }) })
  expect(CameraPreview.start).not.toHaveBeenCalled()
  expect(Capacitor.nativePromise.mock.calls.some(([id]) => id === 'DeckloomCamera')).toBe(false)
})

it('opens the chosen browser camera and falls back to the default when it is gone', async () => {
  Capacitor.isNativePlatform.mockReturnValue(false)
  Capacitor.getPlatform.mockReturnValue('web')
  Capacitor.isPluginAvailable.mockReturnValue(false)
  localStorage.setItem('arcanevault_scanner_camera', 'usb-cam')
  getUserMedia.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'OverconstrainedError' }))
  render(<CardScanner />)
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2))
  expect(getUserMedia.mock.calls[0][0].video.deviceId).toEqual({ exact: 'usb-cam' })
  expect(getUserMedia.mock.calls[1][0].video.facingMode).toEqual({ ideal: 'environment' })
  expect(getScanLog().some(e => e.line.includes('chosen camera unavailable (OverconstrainedError)'))).toBe(true)
  expect(localStorage.getItem('arcanevault_scanner_camera')).toBe('usb-cam')
})

it('lists browser cameras once permission is granted and switches to the picked one', async () => {
  Capacitor.isNativePlatform.mockReturnValue(false)
  Capacitor.getPlatform.mockReturnValue('web')
  Capacitor.isPluginAvailable.mockReturnValue(false)
  const enumerateDevices = vi.fn(async () => [
    { kind: 'videoinput', deviceId: 'front', label: 'Front camera' },
    { kind: 'videoinput', deviceId: 'usb-cam', label: 'USB camera' },
    { kind: 'audioinput', deviceId: 'mic', label: 'Microphone' },
  ])
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia, enumerateDevices } })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await screen.findByText('Camera')
  fireEvent.click(screen.getByRole('button', { name: 'Automatic' }))
  fireEvent.click(await screen.findByText('USB camera'))
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2))
  expect(getUserMedia.mock.calls[1][0].video.deviceId).toEqual({ exact: 'usb-cam' })
  expect(localStorage.getItem('arcanevault_scanner_camera')).toBe('usb-cam')
  expect(stop).toHaveBeenCalled()
})

it('gives every account CameraX without opening the snapshot camera or showing the engine picker', async () => {
  isCurrentUserAdmin.mockResolvedValue(false)
  localStorage.setItem('scanner-mode:tester', 'original')
  Capacitor.nativePromise.mockImplementation(async (id, method) => {
    if (id === 'DeckloomCollector') return { text: '' }
    if (method === 'capabilities') return { version: 1 }
    if (method === 'probe') return { id: 1, width: 256, height: 554 }
    return {}
  })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await waitFor(() => expect(getScanLog().some(e => e.line.includes('analysis ready'))).toBe(true))
  expect(screen.queryByText('Scanner engine (admin)')).toBeNull()
  expect(screen.queryByLabelText('Dual AI')).toBeNull()
  expect(Capacitor.nativePromise).toHaveBeenCalledWith('DeckloomCollector', 'read', expect.anything())
  expect(CameraPreview.start).not.toHaveBeenCalled()
})

it('gives every account Dual AI on an APK without CameraX', async () => {
  isCurrentUserAdmin.mockResolvedValue(false)
  render(<CardScanner />)
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledOnce())
  await waitFor(() => expect(Capacitor.nativePromise).toHaveBeenCalledWith('DeckloomCollector', 'read', expect.anything()))
  expect(getUserMedia).not.toHaveBeenCalled()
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

it('falls back to Dual AI if CameraX binding fails and never runs two previews', async () => {
  Capacitor.nativePromise.mockImplementation(async (id, method) => {
    if (id === 'DeckloomCollector') return { text: '' }
    if (method === 'capabilities') return { version: 1 }
    if (method === 'start') throw new Error('bind failed')
    return {}
  })
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledOnce())
  expect(Capacitor.nativePromise.mock.calls.filter(([, method]) => method === 'start')).toHaveLength(1)
  expect(screen.getByLabelText('Automatic (Dual AI)').checked).toBe(true)
  expect(getScanLog().some(e => e.line.includes('bind failed — using Dual AI'))).toBe(true)
})

it('steps old Android APKs down to Dual AI even with a persisted CameraX selection', async () => {
  App.getInfo.mockResolvedValueOnce({ id: 'com.arcanevault.app', version: '1.0', build: '1' })
  localStorage.setItem('scanner-mode:tester', 'camerax')
  render(<CardScanner />)
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  expect((await screen.findByLabelText('CameraX + Dual AI')).disabled).toBe(true)
  expect(await screen.findByText(/Android build 1 · CameraX requires Android build 894/)).toBeTruthy()
  expect(screen.getByLabelText('Dual AI').checked).toBe(true)
  await waitFor(() => expect(CameraPreview.start).toHaveBeenCalledOnce())
})

it.each(['legacy', 'deferred', 'retry'])('waits for confirmation and routes the clearer CameraX crop to artwork and text matching (%s)', async mode => {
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
    if (method === 'card') return mode === 'legacy' ? { id: params.id, value: 'QQ==' }
      : { id: params.id, value: 'QQ==', reading: true, stripDeferred: true }
    if (method === 'collector') {
      if (mode === 'retry') throw new Error('Read failed')
      return { text: 'R 0044\nFRC • EN' }
    }
    if (method === 'strip') return { id: params.id, strip: btoa('\x00\xff'.repeat(480 * 96)) }
    return {}
  })
  const image = { width: 640, height: 896 }
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ ...image, close: vi.fn() })))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(), getImageData: () => ({ ...image }),
  })
  const warp = vi.spyOn(visionClient, 'loadWarped').mockResolvedValue({
    ok: false, strip: mode === 'legacy' ? new Uint8Array(480 * 192) : null,
  })
  render(<CardScanner />)
  const proceed = await screen.findByText('Continue to scanner')
  // A warm cache used to dismiss the message after 400 ms.
  await new Promise(resolve => setTimeout(resolve, 550))
  expect(screen.getByText('Unlimited scans.')).toBeTruthy()
  // createCameraX.start consumes one frame to verify the camera is live.
  expect(id).toBe(1)
  expect(warp).not.toHaveBeenCalled()
  fireEvent.click(proceed)
  await waitFor(() => expect(warp).toHaveBeenCalledOnce())
  expect(Capacitor.nativePromise).toHaveBeenCalledWith('DeckloomCamera', 'card', { id: 2, read: true, deferStrip: true })
  expect(warp).toHaveBeenCalledWith(expect.objectContaining({ width: 640, height: 896 }), [
    { x: 0, y: 0 }, { x: 640, y: 0 }, { x: 640, y: 896 }, { x: 0, y: 896 },
  ], mode === 'legacy', false)
  const calls = Capacitor.nativePromise.mock.calls
  expect(calls.filter(([, method]) => method === 'collector')).toHaveLength(mode === 'legacy' ? 0 : 1)
  expect(calls.filter(([, method]) => method === 'strip')).toEqual(mode === 'retry' ? [['DeckloomCamera', 'strip', { id: 2 }]] : [])
  expect(calls.filter(([name]) => name === 'DeckloomCollector')).toHaveLength(mode === 'deferred' ? 1 : 2)
  expect(CameraPreview.start).not.toHaveBeenCalled()
})

it('remembers only an explicit confirmation across scanner opens', async () => {
  localStorage.setItem('arcanevault_scanner_used', '1')
  const onClose = vi.fn()
  const first = render(<CardScanner onClose={onClose} />)
  await screen.findByText('Continue to scanner')
  fireEvent.click(screen.getByLabelText('Close scanner'))
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  first.unmount()

  const second = render(<CardScanner />)
  expect(screen.getByText('Unlimited scans.')).toBeTruthy()
  fireEvent.click(await screen.findByText('Continue to scanner'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('Scan').disabled).toBe(false)
  second.unmount()

  render(<CardScanner />)
  expect(screen.queryByText('Unlimited scans.')).toBeNull()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByText('Scan').disabled).toBe(false)
})

it('keeps the first-run instructions visible while loading and permits closing without confirming', async () => {
  let start
  CameraPreview.start.mockImplementationOnce(() => new Promise(resolve => { start = resolve }))
  render(<CardScanner />)
  await waitFor(() => expect(start).toBeTypeOf('function'))
  const instructions = screen.getByText('Unlimited scans.')
  expect(screen.getByText('Preparing scanner…').disabled).toBe(true)
  expect(screen.getByLabelText('Close scanner').disabled).toBe(false)
  start()
  await screen.findByText('Continue to scanner')
  expect(screen.getByText('Unlimited scans.')).toBe(instructions)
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
  // Pinned, so the retry's CameraX does not take over the open camera.
  localStorage.setItem('scanner-mode:tester', 'original')
  let checks = 0
  Capacitor.nativePromise.mockImplementation(async (id, method) => {
    if (id === 'DeckloomCollector') return { text: '' }
    if (method === 'capabilities' && checks++ === 0) throw new Error('Unable to find plugin : DeckloomCamera')
    return { version: 1 }
  })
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

vi.mock('../lib/scryfall', async importOriginal => ({
  ...await importOriginal(),
  sfGet: async path => path.startsWith('/cards/')
    ? { prices: { eur: '1.50', eur_foil: '2.50' }, finishes: ['nonfoil', 'foil'] }
    : null,
}))

function loadScanList() {
  localStorage.setItem('arcanevault_scanner_sounds', '0')
  localStorage.setItem('arcanevault_scan_set_icons', JSON.stringify({ frc: '/frc.svg' }))
  localStorage.setItem('arcanevault_scan_basket', JSON.stringify([{
    uid: 'one', id: 'frc-63', name: 'Talisman of Indulgence', setCode: 'frc', collNum: '63',
    qty: 1, foil: false, language: 'en', condition: 'NM', imageUri: '/talisman.jpg',
  }]))
}

it('edits the latest card directly while keeping scan controls available and the list in sync', async () => {
  loadScanList()
  render(<CardScanner />)
  fireEvent.click(await screen.findByText('Continue to scanner'))
  const summary = screen.getByLabelText('Scanned cards')
  await waitFor(() => expect(summary.textContent).toContain('€1.50'))
  expect(screen.getByText('Talisman of Indulgence').closest('button')).toBeNull()
  expect(screen.getByLabelText('Manual add')).toBeTruthy()
  expect(screen.getByText('Scan').disabled).toBe(false)
  fireEvent.click(screen.getByLabelText('Increase quantity'))
  fireEvent.click(screen.getByLabelText('Foil'))
  fireEvent.click(screen.getByLabelText('Condition: NM'))
  expect(summary.textContent).toContain('€5.00')
  expect(screen.getByLabelText('Change printing')).toBeTruthy()
  expect(screen.getByLabelText('Card language').value).toBe('en')
  expect(screen.getByText('Scan').disabled).toBe(false)
  expect(screen.getByLabelText('Quantity').textContent).toBe('2')
  fireEvent.click(summary)
  const row = within(screen.getByRole('listitem'))
  expect(row.getByLabelText('View card image').querySelector('img').getAttribute('src')).toBe('/talisman.jpg')
  const printing = row.getByLabelText('Change printing')
  expect(printing.textContent).toBe('')
  expect(printing.querySelector('img').getAttribute('src')).toBe('/frc.svg')
  expect(row.getByLabelText('Foil').getAttribute('aria-pressed')).toBe('true')
  expect(row.getByLabelText('Condition: LP')).toBeTruthy()
  fireEvent.click(row.getByLabelText('Decrease quantity'))
  expect(summary.textContent).toContain('€2.50')
  fireEvent.click(row.getByLabelText('Remove'))
  expect(summary.disabled).toBe(true)
  expect(screen.queryByText('Scanned Cards')).toBeNull()
  expect(JSON.parse(localStorage.getItem('arcanevault_scan_basket'))).toEqual([])
  expect(CameraPreview.start).toHaveBeenCalledOnce()
})

it('opens the printing picker from the list icon and applies the selection to that row', async () => {
  loadScanList()
  render(<CardScanner />)
  fireEvent.click(await screen.findByText('Continue to scanner'))
  fireEvent.click(screen.getByLabelText('Scanned cards'))
  const row = within(screen.getByRole('listitem'))
  fireEvent.click(row.getByLabelText('Change printing'))
  fireEvent.click(await screen.findByRole('button', { name: /MRD #255/ }))
  await waitFor(() => expect(screen.queryByText('Choose Printing')).toBeNull())
  expect(row.getByText('MRD #255')).toBeTruthy()
  expect(row.getByLabelText('Change printing').querySelector('svg')).toBeTruthy()
})

it('keeps CameraX running with the editor visible and respects pause across printing changes', async () => {
  loadScanList()
  localStorage.setItem('arcanevault_scanner_autoscan', '1')
  localStorage.setItem('scanner-mode:tester', 'camerax')
  let probes = 0
  Capacitor.nativePromise.mockImplementation(async (name, method) => {
    if (method === 'capabilities') return { version: 1 }
    if (method === 'probe') return { id: ++probes, width: 256, height: 554, corners: null }
    return { text: '' }
  })
  render(<CardScanner />)
  fireEvent.click(await screen.findByText('Continue to scanner'))
  await waitFor(() => expect(probes).toBeGreaterThan(0))
  const initial = probes
  fireEvent.click(screen.getByLabelText('Foil'))
  await waitFor(() => expect(probes).toBeGreaterThan(initial))
  fireEvent.click(screen.getByLabelText('Change printing'))
  await screen.findByText('Choose Printing')
  const before = probes
  await new Promise(resolve => setTimeout(resolve, 180))
  expect(probes).toBe(before)
  fireEvent.click(screen.getByLabelText('Close printing picker'))
  await waitFor(() => expect(probes).toBeGreaterThan(before))
  fireEvent.click(screen.getByText('Pause'))
  fireEvent.click(screen.getByLabelText('Condition: NM'))
  expect(screen.getByLabelText('Condition: LP')).toBeTruthy()
  fireEvent.click(screen.getByText('Resume'))
  const resumed = probes
  await waitFor(() => expect(probes).toBeGreaterThan(resumed))
  expect(Capacitor.nativePromise.mock.calls.filter(([, method]) => method === 'start')).toHaveLength(1)
})

it('keeps search and settings reachable before the first result', async () => {
  render(<CardScanner />)
  fireEvent.click(await screen.findByText('Continue to scanner'))
  expect(screen.getByLabelText('Scanned cards').disabled).toBe(true)
  fireEvent.click(screen.getByLabelText('Manual add'))
  expect(screen.getByPlaceholderText('Search card name…')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Close manual add'))
  await waitFor(() => expect(screen.queryByText('Add Card Manually')).toBeNull())
  fireEvent.click(screen.getByLabelText('Scanner settings'))
  fireEvent.click(screen.getByRole('switch', { name: 'Auto-scan' }))
  expect(screen.getByText('Pause')).toBeTruthy()
  expect(screen.getByText('Next card')).toBeTruthy()
  expect(CameraPreview.start).toHaveBeenCalledOnce()
})

vi.mock('../lib/cardSearch', async importOriginal => ({
  ...await importOriginal(),
  fetchPrintingsByName: async name => [
    { id: 'frc-63', name, set: 'frc', collector_number: '63' },
    { id: 'mrd-255', name, set: 'mrd', collector_number: '255' },
  ],
}))

it('keeps the latest card controls visible after changing its printing', async () => {
  loadScanList()
  render(<CardScanner />)
  fireEvent.click(await screen.findByText('Continue to scanner'))
  fireEvent.click(screen.getByLabelText('Change printing'))
  expect((await screen.findByRole('button', { name: /FRC #63/, pressed: true })).disabled).toBe(false)
  fireEvent.change(screen.getByPlaceholderText(/Filter by set/), { target: { value: '#255' } })
  expect(screen.queryByRole('button', { name: /FRC #63/, pressed: true })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /MRD #255/ }))
  await waitFor(() => expect(screen.queryByText('Choose Printing')).toBeNull())
  expect(screen.getByText('MRD #255')).toBeTruthy()
  expect(screen.getByLabelText('Condition: NM')).toBeTruthy()
  expect(CameraPreview.start).toHaveBeenCalledOnce()
})
