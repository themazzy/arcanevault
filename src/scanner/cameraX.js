import { Capacitor, registerPlugin } from '@capacitor/core'

const name = 'DeckloomCamera'
const plugin = registerPlugin(name)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function call(method, params = {}, timeout = 2000) {
  let timer
  try {
    const native = typeof Capacitor.nativePromise === 'function'
      ? Capacitor.nativePromise(name, method, params)
      : plugin[method](params)
    return await Promise.race([native, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('CameraX ' + method + ' timeout')), timeout)
    })])
  } finally {
    clearTimeout(timer)
  }
}

export async function checkCameraX() {
  if (Capacitor.getPlatform?.() !== 'android') return null
  const advertised = Capacitor.isPluginAvailable?.(name) === true
  const start = performance.now()
  let status
  try {
    const reply = await call('capabilities')
    status = reply?.version === 1 ? 'ready' : 'unsupported'
  } catch (e) {
    if (e?.code === 'UNIMPLEMENTED' || /unable to find plugin|not implemented/i.test(e?.message)) status = 'missing'
    else if (/timeout/i.test(e?.message)) status = 'timeout'
    else status = 'error'
  }
  return { status, advertised, ms: Math.round(performance.now() - start) }
}

export function cameraXMessage(build, status) {
  if (status === 'ready') return 'CameraX ready.'
  if (status === 'timeout') return 'CameraX check timed out.'
  if (status === 'error') return 'CameraX check failed.'
  if (status === 'checking') return 'Checking CameraX…'
  if (Number(build) > 0 && Number(build) < 894) return 'CameraX requires Android build 894 or later.'
  if (status === 'missing') return 'Android couldn’t find the CameraX plugin.'
  return 'CameraX returned an unsupported response.'
}

export const setCameraXTorch = on => call('torch', { on })

// Serialize ownership even if the scanner unmounts and immediately reopens.
let cameraQueue = Promise.resolve()
export function queueCamera(task) {
  cameraQueue = cameraQueue.catch(() => {}).then(task)
  return cameraQueue
}

// A plain loop: Uint8Array.from with a mapping function calls it once per
// byte, ~7x slower on the ~250 KB of base64 each card crop arrives as.
export function fromBase64(text) {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// One reused canvas, kept on the CPU: a default 2D canvas is GPU-backed in
// the Android WebView, so every getImageData was a GPU readback (APK 904:
// decode= 30-66 ms per crop, as long as the bridge call itself).
let decodeCanvas = null, decodeCtx = null
async function decodeCard(jpeg) {
  const bytes = fromBase64(jpeg)
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
  try {
    if (!decodeCtx) {
      decodeCanvas = document.createElement('canvas')
      decodeCtx = decodeCanvas.getContext('2d', { willReadFrequently: true })
    }
    if (decodeCanvas.width !== bitmap.width) decodeCanvas.width = bitmap.width
    if (decodeCanvas.height !== bitmap.height) decodeCanvas.height = bitmap.height
    const ctx = decodeCtx
    ctx.drawImage(bitmap, 0, 0)
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height)
  } finally {
    bitmap.close()
  }
}

// The preview quad is used for tracking only. Native has already projected
// its exact frame into an upright card, so recognition uses the whole crop.
export function cropCorners({ width, height }) {
  return [{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }]
}

export function createCameraX(invoke = call, decode = decodeCard) {
  let closed = false, lastId = 0, canHold = true
  // One identified crop from native: a live slot by frame id, or, with
  // corners, the held frame cut at those corners (its small copy's pixels).
  async function crop(id, corners, read = true) {
    if (closed) return null
    try {
      const start = performance.now()
      // read: APK 906+ starts ML Kit on this frame's collector strip right
      // away (`reading` in the reply). Older APKs ignore the flag.
      const options = { id, read, deferStrip: read }
      if (corners) options.corners = corners.flatMap(p => [p.x, p.y])
      const reply = await invoke('card', options)
      if (closed || reply.id !== id) return null
      // The call's time beyond native's own encode is the bridge; decode is
      // base64 to pixels in the WebView.
      const answered = performance.now()
      const image = await decode(reply.value)
      // APK 900+: the collector strip cut from the full analysis frame.
      if (typeof reply.strip === 'string') image.nativeStrip = fromBase64(reply.strip)
      const call = Math.round(answered - start), decoded = Math.round(performance.now() - answered)
      if (reply.reading === true) image.earlyRead = () => collector(id)
      if (image.earlyRead && reply.stripDeferred === true) {
        image.requestStrip = async () => {
          if (closed) return null
          try {
            const result = await invoke('strip', { id }, 500)
            return !closed && result.id === id && typeof result.strip === 'string' ? fromBase64(result.strip) : null
          } catch { return null }
        }
      }
      image.nativeTiming = `card encode=${reply.encode ?? '?'}ms age=${reply.age ?? '?'}ms call=${call}ms decode=${decoded}ms` +
        ` kb=${Math.round(((reply.value?.length ?? 0) + (reply.strip?.length ?? 0)) / 1024)}`
      return image
    } catch (e) {
      if (e.code === 'STALE' || closed) return null
      throw e
    }
  }
  // The early read's answer, in readCollector's shape. `ms` is how long the
  // scan waited for it, `ml` how long ML Kit took from the moment the crop
  // was cut. Never throws: a failed read falls back to the web-side reader.
  async function collector(id) {
    const start = performance.now()
    try {
      const reply = await invoke('collector', { id }, 1000)
      const text = typeof reply?.text === 'string' ? reply.text.trim() : null
      return { status: text === null ? 'error' : text ? 'read' : 'empty', text: text ?? '',
        ms: Math.round(performance.now() - start), ml: reply?.ms }
    } catch (e) {
      return { status: /timeout/i.test(e?.message) ? 'timeout' : 'error', ms: Math.round(performance.now() - start) }
    }
  }
  // When native finds no card: keep the next frame at full resolution and
  // return a small upright copy for the JS edge finder. Null when native
  // found a card in that frame after all, or the APK predates `hold`.
  async function hold() {
    if (closed || !canHold) return null
    let reply
    try {
      reply = await invoke('hold', {}, 1500)
    } catch (e) {
      if (e?.code === 'UNIMPLEMENTED' || /not implemented|not a function/i.test(e?.message)) canHold = false
      if (!canHold || e?.code === 'STALE' || closed) return null
      throw e
    }
    if (closed || reply?.found || typeof reply?.value !== 'string') return null
    const image = await decode(reply.value)
    return {
      frameId: reply.id, image, width: reply.width, height: reply.height, copy: reply.copy,
      getFullImageData: (corners, read) => crop(reply.id, corners, read),
    }
  }
  async function next(timeout = 800) {
    const until = performance.now() + timeout
    do {
      if (closed) return null
      const info = await invoke('probe')
      if (closed) return null
      if (info.id > lastId) {
        const { id, width, height, corners, thumb, support, quality, clipped, sensor, fps, detect, total } = info
        lastId = id
        const detail = `cameraX ${sensor} ${fps}fps native=${total}ms det=${detect}ms` +
          (info.copy != null ? ` copy=${info.copy}ms warp=${info.warp}ms` : '') + (info.layered ? ' multi-rim' : '')
        return {
          frameId: id, sw: width, sh: height, w: 640, h: 896,
          detection: { corners: corners ?? null, method: detail, thumb, support, quality, clipped },
          getFullImageData: read => corners ? crop(id, null, read) : null,
          hold: corners ? null : hold,
        }
      }
      await wait(18)
    } while (performance.now() < until)
    return null
  }
  return {
    next,
    async start() {
      const result = await invoke('start', {}, 15000)
      if (!await next(4500)) throw new Error('No CameraX frames')
      return result
    },
    async stop() {
      closed = true
      await invoke('stop', {}, 3500)
    },
  }
}
