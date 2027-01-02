// "A new version of the Android app is ready" — for people inside an APK
// whose build is older than the one published at download.deckloom.app.
//
// build-android.yml uploads latest.json beside DeckLoom.apk after each
// published build: { build, sha, url, published_at }. versionCode is the
// Actions run number, so builds compare as integers. The app loads the live
// web bundle, so this reaches every installed APK with a web deploy; no APK
// change is needed.

import { Capacitor, CapacitorHttp } from '@capacitor/core'

export const LATEST_URL = 'https://download.deckloom.app/latest.json'
const ALLOWED_PREFIX = 'https://download.deckloom.app/'
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
// Builds before this were each signed with a throwaway key, so Android refuses
// to install the download over them: the old app has to be uninstalled first.
export const FIRST_SHARED_KEY_BUILD = 918
export const UPDATE_SNOOZE_KEY = 'av_android_update_snooze'
export const UPDATE_SNOOZE_DAYS = 3

/** Validated { build, url } or null. Only our own download host is accepted. */
export function parseLatest(json) {
  const build = Number.parseInt(json?.build, 10)
  const url = typeof json?.url === 'string' ? json.url : ''
  if (!Number.isFinite(build) || build <= 0) return null
  if (!url.startsWith(ALLOWED_PREFIX)) return null
  return { build, url }
}

export const needsUninstallFirst = installed => Number.isFinite(installed) && installed < FIRST_SHARED_KEY_BUILD

export function isUpdateAvailable(installedBuild, latest) {
  const installed = Number.parseInt(installedBuild, 10)
  return Number.isFinite(installed) && latest != null && latest.build > installed
}

/** Snoozed per build: a newer build than the one dismissed shows again at once. */
export function isUpdateSnoozed(latest, raw, now = Date.now()) {
  if (!latest || !raw) return false
  try {
    const { build, until } = JSON.parse(raw)
    return build === latest.build && now < until
  } catch { return false }
}

export function snoozeUpdate(latest, now = Date.now()) {
  try {
    localStorage.setItem(UPDATE_SNOOZE_KEY, JSON.stringify({
      build: latest?.build ?? 0, until: now + UPDATE_SNOOZE_DAYS * 86_400_000,
    }))
  } catch { /* private mode */ }
}

export const isAndroidApp = () => {
  try { return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android' } catch { return false }
}

export async function getInstalledBuild() {
  const { App } = await import('@capacitor/app')
  const info = await App.getInfo()
  return Number.parseInt(info?.build, 10) || null
}

// The native HTTP plugin ships in every APK and needs no CORS; fetch is the
// fallback for a WebView where it fails.
async function fetchLatestJson() {
  try {
    const res = await CapacitorHttp.get({ url: LATEST_URL, headers: { 'Cache-Control': 'no-cache' } })
    if (res?.status === 200) return typeof res.data === 'string' ? JSON.parse(res.data) : res.data
  } catch { /* fall through */ }
  const res = await fetch(LATEST_URL, { cache: 'no-store' })
  if (!res.ok) throw new Error(`latest.json ${res.status}`)
  return res.json()
}

let cached = null // { at, value: { installed, latest } }
let inflight = null

/** { installed, latest, available } or null (not the Android app, or offline). */
export async function checkAndroidUpdate({ force = false } = {}) {
  if (!isAndroidApp()) return null
  if (!force && cached && Date.now() - cached.at < CHECK_EVERY_MS) return cached.value
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const [installed, json] = await Promise.all([getInstalledBuild(), fetchLatestJson()])
      const latest = parseLatest(json)
      const value = { installed, latest, available: isUpdateAvailable(installed, latest) }
      cached = { at: Date.now(), value }
      return value
    } catch {
      return null
    } finally {
      inflight = null
    }
  })()
  return inflight
}
