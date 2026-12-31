// Suggests installing DeckLoom to people using the website in a phone browser.
//
// There is no store listing yet, so each platform gets the best install that
// exists today:
//   - Android: Chrome's own install prompt for the web app (beforeinstallprompt),
//     with a note that a standalone Android app is on its way, and a download
//     link for it once ANDROID_APK_URL is filled in. With neither a prompt nor
//     a link, nothing is shown: a popup that leads nowhere is worse than none.
//   - iPhone: an App Store link if set, otherwise "Add to Home Screen" steps.
//     iOS has no install prompt an app can call.
// Never shown inside the Capacitor app or an already installed web app.

import { Capacitor } from '@capacitor/core'

// Newest main build, uploaded by build-android.yml (see CLAUDE.md, "Install
// suggestion"). Every build is signed with the shared key, so it installs over
// the previous one. Clear this if that ever stops being true: a fresh-key APK
// needs an uninstall that wipes the app's local data.
export const ANDROID_APK_URL = 'https://download.deckloom.app/DeckLoom.apk'
export const IOS_APP_URL = ''

export const SNOOZE_KEY = 'av_install_prompt_snoozed_until'
export const SNOOZE_DAYS = 14
const DAY_MS = 86_400_000

/** 'ios' | 'android' | null — phones only. */
export function detectPhonePlatform(ua = '', { maxTouchPoints = 0 } = {}) {
  if (/iPhone|iPod/i.test(ua)) return 'ios'
  // iPadOS reports a desktop Mac UA; it is a tablet, not a phone.
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return null
  if (/Android/i.test(ua) && /Mobile/i.test(ua)) return 'android'
  return null
}

/**
 * What the popup should offer, or null for no popup.
 * Pure, so every branch is testable.
 */
export function pickInstallOffer({
  platform,
  isNative = false,
  isStandalone = false,
  canPromptInstall = false,
  snoozedUntil = 0,
  now = Date.now(),
  apkUrl = ANDROID_APK_URL,
  iosUrl = IOS_APP_URL,
} = {}) {
  if (!platform || isNative || isStandalone) return null
  if (snoozedUntil && now < snoozedUntil) return null
  if (platform === 'android') {
    if (canPromptInstall) return { platform, kind: 'prompt', apkUrl: apkUrl || null }
    if (apkUrl) return { platform, kind: 'apk', url: apkUrl }
    return null
  }
  if (platform === 'ios') {
    if (iosUrl) return { platform, kind: 'store', url: iosUrl }
    return { platform, kind: 'homescreen' }
  }
  return null
}

export function readSnoozedUntil() {
  try { return Number(localStorage.getItem(SNOOZE_KEY)) || 0 } catch { return 0 }
}

export function snoozeInstallPrompt(days = SNOOZE_DAYS, now = Date.now()) {
  try { localStorage.setItem(SNOOZE_KEY, String(now + days * DAY_MS)) } catch { /* private mode */ }
}

// Installed for good: never ask again on this browser.
export function markInstalled() {
  try { localStorage.setItem(SNOOZE_KEY, String(Number.MAX_SAFE_INTEGER)) } catch { /* private mode */ }
}

export function isStandaloneDisplay() {
  try {
    return window.matchMedia?.('(display-mode: standalone)')?.matches === true
      || window.navigator.standalone === true
  } catch { return false }
}

export function isNativeShell() {
  try { return Capacitor.isNativePlatform() } catch { return false }
}

// beforeinstallprompt fires once, early, and only for listeners already
// attached, so the capture starts from main.jsx before React renders.
let deferredPrompt = null
const listeners = new Set()
const notify = () => listeners.forEach(fn => fn())

export function captureInstallPrompt() {
  if (typeof window === 'undefined' || window.__deckloomInstallCapture) return
  window.__deckloomInstallCapture = true
  window.addEventListener('beforeinstallprompt', event => {
    // Keep Chrome's mini-infobar from competing with our own popup.
    event.preventDefault()
    deferredPrompt = event
    notify()
  })
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null
    markInstalled()
    notify()
  })
}

export const hasInstallPrompt = () => deferredPrompt != null

export function subscribeInstallPrompt(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Shows Chrome's install dialog. Resolves 'accepted' | 'dismissed' | 'unavailable'. */
export async function runInstallPrompt() {
  const event = deferredPrompt
  if (!event) return 'unavailable'
  deferredPrompt = null // a prompt event can only be used once
  notify()
  try {
    await event.prompt()
    const choice = await event.userChoice
    return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed'
  } catch {
    return 'unavailable'
  }
}
