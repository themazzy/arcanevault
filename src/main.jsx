import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { handleChunkLoadError } from './lib/chunkRecovery'
import { registerNativeAuthDeepLinkHandler } from './lib/nativeAuth'
import { installRandomUUIDPolyfill } from './lib/uuid'
import { startServiceWorkerUpdateChecks } from './lib/swUpdate'
import { initAnalytics } from './lib/analytics'
import { captureInstallPrompt } from './lib/installPrompt'

installRandomUUIDPolyfill()
registerNativeAuthDeepLinkHandler()
startServiceWorkerUpdateChecks()
initAnalytics()
captureInstallPrompt()

// Capture recent console errors/warnings for bug reports
window.__arcaneErrors = []
const _origConsoleError = console.error.bind(console)
const _origConsoleWarn = console.warn.bind(console)
const _pushArcaneError = (level, args) => {
  window.__arcaneErrors.push({
    level,
    ts: new Date().toISOString(),
    msg: args.map(a => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' '),
  })
  if (window.__arcaneErrors.length > 20) window.__arcaneErrors.shift()
}
console.error = (...args) => { _pushArcaneError('error', args); _origConsoleError(...args) }
console.warn  = (...args) => { _pushArcaneError('warn',  args); _origConsoleWarn(...args)  }
window.addEventListener('error', e => _pushArcaneError('uncaught', [e.error || e.message]))
window.addEventListener('unhandledrejection', e => _pushArcaneError('unhandledrejection', [e.reason]))
window.addEventListener('vite:preloadError', e => {
  if (handleChunkLoadError(e.payload)) e.preventDefault()
})

// Service worker registration is injected by vite-plugin-pwa (autoUpdate).
// Clean up the legacy hand-rolled image cache from the old public/sw.js.
if (typeof caches !== 'undefined') {
  caches.delete('arcanevault-images-v1').catch(() => {})
}

// Idle-time scanner warmup for devices that have used the scanner before:
// hash-pack chunks into IndexedDB, opencv.js into the HTTP/SW cache. Dynamic
// import keeps the scanner code out of the initial bundle.
const scheduleIdle = window.requestIdleCallback?.bind(window) ?? (cb => setTimeout(cb, 4000))
window.addEventListener('load', () => {
  scheduleIdle(() => {
    import('./scanner/prefetch')
      .then(m => m.maybePrefetchScannerAssets())
      .catch(() => {})
  })
}, { once: true })


createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>
)
