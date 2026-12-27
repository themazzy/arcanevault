// Feed the grayscale strip to Leptonica without a canvas or a JPEG round trip.
// Tesseract runs in a dedicated worker with only the LSTM English model.
const header = new TextEncoder().encode('P5\n480 192\n255\n')

export function createStripReader(core, model) {
  core.FS.writeFile('eng.traineddata', model)
  const api = new core.TessBaseAPI()
  if (api.Init(null, 'eng', 1) !== 0) throw new Error('OCR initialization failed')
  api.SetPageSegMode(6) // one block, including both lines on modern cards
  const image = new Uint8Array(header.length + 480 * 192)
  image.set(header)
  return gray => {
    if (gray.length !== 480 * 192) throw new Error('Invalid OCR strip')
    image.set(gray, header.length)
    core.FS.writeFile('/input', image)
    try {
      if (api.SetImageFile(1, 0) !== 0) throw new Error('Invalid OCR image')
      return api.GetUTF8Text().trim()
    } finally {
      api.Clear()
      core.FS.unlink('/input')
      image.fill(0, header.length)
    }
  }
}
