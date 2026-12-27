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

async function decodeCard(jpeg) {
  const bytes = Uint8Array.from(atob(jpeg), c => c.charCodeAt(0))
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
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
  let closed = false, lastId = 0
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
          async getFullImageData() {
            if (closed || !corners) return null
            try {
              const crop = await invoke('card', { id })
              if (closed || crop.id !== id) return null
              const image = await decode(crop.value)
              // APK 900+: the collector strip cut from the full analysis frame.
              if (typeof crop.strip === 'string') image.nativeStrip = Uint8Array.from(atob(crop.strip), c => c.charCodeAt(0))
              image.nativeTiming = `card encode=${crop.encode ?? '?'}ms age=${crop.age ?? '?'}ms`
              return image
            } catch (e) {
              if (e.code === 'STALE' || closed) return null
              throw e
            }
          },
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
