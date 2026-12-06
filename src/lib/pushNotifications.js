import { Capacitor } from '@capacitor/core'
import { sb } from './supabase'
import { isNativeApp } from './nativeAuth'
import { clearBackgroundAlerts } from './backgroundAlerts'

/**
 * Real push (Firebase Cloud Messaging) for social notifications.
 *
 * Likes, comments, follows and trade activity are written by server triggers,
 * which also hand the row to the send-push Edge Function (migration
 * 20261206120000). This module's only job is to tell the server where this
 * phone is: it registers the FCM token against the signed-in account, and
 * takes it away again when notifications are switched off or the user signs
 * out.
 *
 * Price moves are NOT pushed: prices change once a day and the background
 * runner handles them from the app's own watchlist (backgroundAlerts.js).
 *
 * The plugin is lazy-loaded for the same reason as LocalNotifications: the web
 * bundle is shared with every browser session.
 */

export const PUSH_CHANNEL_ID = 'social'
const TOKEN_KEY = 'deckloom_push_token'

let modulePromise = null
let listenersAdded = false
let openHandler = null

// Resolves to the module, not the plugin: a Capacitor plugin Proxy answers
// `then`, so a promise resolved with one never settles (see nativeNotifications).
function loadModule() {
  if (!modulePromise) {
    modulePromise = import('@capacitor/push-notifications').catch(() => null)
  }
  return modulePromise
}

/**
 * True when the installed APK carries the push plugin. The web bundle reaches
 * phones before a new APK does, so older installs simply do nothing here.
 *
 * The plugin and android/app/google-services.json ship together: calling
 * register() on a build without Firebase configured crashes the app, so the
 * Android workflow refuses to build without that file.
 */
function pluginInstalled() {
  try { return Capacitor.isPluginAvailable('PushNotifications') } catch { return false }
}

function readStoredToken() {
  try { return localStorage.getItem(TOKEN_KEY) || '' } catch { return '' }
}

function storeToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Private mode or quota: only costs the runner/push de-duplication.
  }
}

/**
 * True when this phone has registered for push. The background runner uses it
 * to stop checking social notifications itself, which would otherwise buzz a
 * second time hours after the push.
 */
export function pushActiveOnDevice() {
  return isNativeApp() && !!readStoredToken()
}

async function addListeners(plugin) {
  if (listenersAdded) return
  listenersAdded = true

  await plugin.addListener('registration', async ({ value }) => {
    if (!value) return
    const { error } = await sb.rpc('register_push_token', { p_token: value, p_platform: 'android' })
    if (!error) storeToken(value)
  })

  await plugin.addListener('registrationError', () => {
    storeToken('')
  })

  // Fires for a tap whether the app was open, backgrounded or cold-started by
  // the tap itself (the plugin retains that one until a listener exists).
  await plugin.addListener('pushNotificationActionPerformed', action => {
    const route = action?.notification?.data?.route
    if (typeof route === 'string' && route.startsWith('/')) openHandler?.(route)
  })
}

/**
 * Registers this phone for push, if the OS permission is already granted.
 * Never prompts — the Settings toggle owns the prompt. Safe to call on every
 * app open: the server only writes when the token or owner changed.
 *
 * `onOpen(route)` is called when a push is tapped.
 */
export async function startPush({ onOpen } = {}) {
  if (onOpen) openHandler = onOpen
  if (!isNativeApp() || !pluginInstalled()) return false
  const plugin = (await loadModule())?.PushNotifications
  if (!plugin) return false

  try {
    const { receive } = await plugin.checkPermissions()
    if (receive !== 'granted') return false

    // A channel's importance is fixed once created, so it is created at HIGH
    // from the start (see ensureChannel in nativeNotifications.js).
    await plugin.createChannel({
      id: PUSH_CHANNEL_ID,
      name: 'Social',
      description: 'Likes, comments, follows and trades',
      importance: 4,
      visibility: 1,
    }).catch(() => {})

    await addListeners(plugin)
    await plugin.register()
    return true
  } catch {
    return false
  }
}

/** Stops push on this phone and removes its token from the account. */
export async function stopPush() {
  const token = readStoredToken()
  storeToken('')
  if (token) {
    try { await sb.rpc('unregister_push_token', { p_token: token }) } catch { /* best effort */ }
  }
  if (!isNativeApp() || !pluginInstalled()) return
  const plugin = (await loadModule())?.PushNotifications
  try { await plugin?.unregister() } catch { /* best effort */ }
}

/**
 * Everything this phone would otherwise keep notifying about after sign-out:
 * the push token (server side, so it needs the session — call BEFORE signOut)
 * and the background runner's mirrored config.
 */
export async function releaseDeviceNotifications() {
  await Promise.allSettled([stopPush(), clearBackgroundAlerts()])
}

/** Fired by Settings when the phone toggle or the OS permission changes. */
export const PHONE_NOTIFICATIONS_CHANGED = 'av:phone-notifications-changed'
