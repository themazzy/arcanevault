import { Capacitor, registerPlugin } from '@capacitor/core'

const native = registerPlugin('DeckloomCollector')

export function hasCollectorReader() {
  return Capacitor.isPluginAvailable?.('DeckloomCollector') === true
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
    return { text, status: !result ? 'timeout' : text ? 'read' : 'empty', ms: Math.round(performance.now() - start) }
  } catch (e) {
    return { status: e?.code === 'BUSY' ? 'busy' : 'error', ms: Math.round(performance.now() - start) }
  } finally {
    clearTimeout(timer)
  }
}
