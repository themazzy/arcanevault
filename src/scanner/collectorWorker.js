import coreUrl from 'tesseract.js-core/tesseract-core-simd-lstm.js?url'
import wasmUrl from 'tesseract.js-core/tesseract-core-simd-lstm.wasm?url'
import modelUrl from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url'
import { createStripReader } from './collectorOcr.js'

// All assets are content-named and served by DeckLoom. No camera data
// leaves this worker. Some hosts transparently decompress .gz responses.
async function load() {
  self.importScripts(coreUrl)
  const [binary, response] = await Promise.all([fetch(wasmUrl), fetch(modelUrl)])
  if (!binary.ok || !response.ok) throw new Error('Could not load OCR engine')
  const [wasmBinary, compressed] = await Promise.all([binary.arrayBuffer(), response.arrayBuffer()])
  const core = await self.TesseractCore({ wasmBinary })
  let model = new Uint8Array(compressed)
  if (model[0] === 31 && model[1] === 139) {
    const stream = new Blob([model]).stream().pipeThrough(new DecompressionStream('gzip'))
    model = new Uint8Array(await new Response(stream).arrayBuffer())
  }
  return createStripReader(core, model)
}

let ready
self.onmessage = async ({ data }) => {
  try {
    ready ??= load()
    const read = await ready
    self.postMessage({ text: read(data) })
  } catch {
    self.postMessage({ error: true })
  }
}
