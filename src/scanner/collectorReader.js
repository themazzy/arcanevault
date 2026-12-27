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
// A timeout does NOT end the worker: restarting it reloads the ~6 MB engine and
// model, which on a phone takes longer than one read's budget, so every later
// read would time out too. Each job carries an id instead, and a late answer is
// dropped. Only a worker that stays silent for HUNG_MS is replaced.
const HUNG_MS = 15000

export function createLocalReader() {
  let worker, pending, running = null, seq = 0
  function finish(result) {
    clearTimeout(pending?.timer)
    pending?.resolve(result)
    pending = null
  }
  function close(status = 'closed') {
    worker?.terminate()
    worker = null
    running = null
    finish({ status })
  }
  function readGray(gray, timeoutMs = 1000) {
    if (pending) return Promise.resolve({ status: 'busy', ms: 0 })
    // The previous job timed out but is still running. Wait for it rather
    // than queueing frames behind it, unless it has hung outright.
    if (running) {
      if (performance.now() - running.since < HUNG_MS) return Promise.resolve({ status: 'busy', ms: 0 })
      close('timeout')
    }
    const start = performance.now()
    const id = ++seq
    return new Promise(resolve => {
      pending = { id, resolve, timer: setTimeout(() => finish({ status: 'timeout' }), timeoutMs) }
      running = { id, since: start }
      try {
        if (!worker) {
          const current = new Worker(new URL('./collectorWorker.js', import.meta.url))
          worker = current
          current.onerror = () => { if (worker === current) close('error') }
          current.onmessage = ({ data }) => {
            if (worker !== current) return
            if (data?.id === running?.id) running = null
            if (data?.error || typeof data?.text !== 'string') {
              close('error')
              return
            }
            if (pending && data.id === pending.id) finish({ status: data.text ? 'read' : 'empty', text: data.text })
          }
        }
        worker.postMessage({ id, gray })
      } catch {
        close('error')
      }
    }).then(result => ({ ...result, ms: Math.round(performance.now() - start) }))
  }
  return { readGray, close }
}
