import { Capacitor, registerPlugin } from '@capacitor/core'

const name = 'DeckloomCollector'
const plugin = registerPlugin(name)

// Capacitor's generated proxy captures the plugin header at registration.
// Android's promise bridge can still reach #890's reader without that header.
// Probe and real scans must use the same path.
function directBridge() {
  return Capacitor.getPlatform?.() === 'android' && typeof Capacitor.nativePromise === 'function'
}

export function canCheckReader() {
  return Capacitor.getPlatform?.() === 'android' || Capacitor.isPluginAvailable?.(name) === true
}

const native = {
  read(options) {
    return directBridge() ? Capacitor.nativePromise(name, 'read', options) : plugin.read(options)
  },
}

// Check the actual reader, including ML Kit startup, without sending a photo.
// The normal scan budget is too short for some first calls after installation.
export async function checkCollectorReader() {
  const advertised = Capacitor.isPluginAvailable?.(name) === true
  const path = directBridge() ? 'android' : 'plugin'
  const result = await readCollector(new Uint8Array(480 * 192).fill(255), native, 5000)
  const status = ['empty', 'read'].includes(result.status) ? 'ready' : result.status
  return { status, log: `[reader] ${path} advertised=${advertised} test=${status} ${result.ms}ms` }
}

// Only the small grayscale crop crosses the local bridge. Don't retain a
// photo or include arbitrary OCR output in diagnostics.
export async function readCollector(gray, reader = native, timeoutMs = 700) {
  const start = performance.now()
  let timer
  try {
    let bytes = ''
    for (let i = 0; i < gray.length; i += 8192) {
      bytes += String.fromCharCode(...gray.subarray(i, i + 8192))
    }
    const result = await Promise.race([
      reader.read({ gray: btoa(bytes) }),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs) }),
    ])
    const text = result?.text?.trim() || ''
    const status = !result ? 'timeout' : typeof result.text !== 'string' ? 'error' : text ? 'read' : 'empty'
    return { text, status, ms: Math.round(performance.now() - start) }
  } catch (e) {
    const missing = e?.code === 'UNIMPLEMENTED' || /unable to find plugin/i.test(e?.message ?? '')
    const status = missing ? 'missing' : e?.code === 'BUSY' ? 'busy' : 'error'
    return { status, ms: Math.round(performance.now() - start) }
  } finally {
    clearTimeout(timer)
  }
}

// One reader per scanner session. Bound both startup and inference. A timed-out
// request must never satisfy a subsequent frame, even when the worker is slow.
export function createLocalReader() {
  let worker, pending
  function finish(result) {
    clearTimeout(pending?.timer)
    pending?.resolve(result)
    pending = null
  }
  function close(status = 'closed') {
    worker?.terminate()
    worker = null
    finish({ status })
  }
  function readGray(gray, timeoutMs = 1000) {
    if (pending) return Promise.resolve({ status: 'busy', ms: 0 })
    const start = performance.now()
    return new Promise(resolve => {
      pending = { resolve, timer: setTimeout(() => close('timeout'), timeoutMs) }
      try {
        if (!worker) {
          const current = new Worker(new URL('./collectorWorker.js', import.meta.url))
          worker = current
          current.onerror = () => { if (worker === current) close('error') }
          current.onmessage = ({ data }) => {
            if (worker !== current) return
            if (typeof data?.text !== 'string') close('error')
            else finish({ status: data.text ? 'read' : 'empty', text: data.text })
          }
        }
        worker.postMessage(gray)
      } catch {
        close('error')
      }
    }).then(result => ({ ...result, ms: Math.round(performance.now() - start) }))
  }
  return { readGray, close }
}
