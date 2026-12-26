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
  return directBridge() || Capacitor.isPluginAvailable?.(name) === true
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
