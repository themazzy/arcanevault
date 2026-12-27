// CardAnalyzer's 256-px luminance: (3R+6G+B)/10, averaged over a 2x2 grid
// of source pixels per output pixel. Keep in step with CardAnalyzer.process.
export function luminance256(rgba, W, H) {
  const w = 256, h = Math.round(H * 256 / W), out = new Uint8Array(w * h)
  const hx = Math.max(1, Math.floor(W / w / 2)), hy = Math.max(1, Math.floor(H / h / 2))
  const luma = p => Math.floor((3 * rgba[p] + 6 * rgba[p + 1] + rgba[p + 2]) / 10)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = Math.floor(x * W / w), sy = Math.floor(y * H / h)
    const sx1 = Math.min(W - 1, sx + hx), sy1 = Math.min(H - 1, sy + hy)
    out[y * w + x] = (luma((sy * W + sx) * 4) + luma((sy * W + sx1) * 4) + luma((sy1 * W + sx) * 4) + luma((sy1 * W + sx1) * 4)) >> 2
  }
  return { out, w, h }
}
