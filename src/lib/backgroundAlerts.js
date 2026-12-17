import { Capacitor } from '@capacitor/core'
import { isNativeApp } from './nativeAuth'
import { historySource } from './priceHistory'
import { ALERT_DEFAULTS } from './priceAlerts'

/**
 * Feeds the background notification runner.
 *
 * public/runners/notifications.js executes in its own JS context with no DOM,
 * no IndexedDB and no access to app code — only a key-value store. So
 * everything it needs is mirrored here while the app is open, and the runner
 * then works for days without the app being launched.
 *
 * Two credentials go across, and neither is a session. Price moves come from
 * card_price_moves with the anon key, because that table is public reference
 * data. Social notifications come from get_notification_digest with a device
 * key, because they are behind RLS — and holding a real session in a context
 * that may not run for a week would mean refreshing it, which rotates the
 * refresh token and can sign the user out of the app.
 */

const KV_KEYS = [
  'bgUrl', 'bgKey', 'bgCurrency', 'bgSymbol',
  'bgMinPct', 'bgMinValue', 'bgDays', 'bgWatch', 'bgNotifyKey',
]

/**
 * Must match plugins.BackgroundRunner in capacitor.config.json (a test pins it).
 *
 * The config travels as `details.config` on the runner's own scheduled event,
 * not on an event of its own — see the top of public/runners/notifications.js
 * for why a new event name would hang every plugin call on an older APK.
 */
export const RUNNER_LABEL = 'app.deckloom.notifications'
export const RUNNER_EVENT = 'checkNotifications'

/**
 * Writes values into the runner's key-value store.
 *
 * The plugin has no method for this; the only way in is dispatchEvent, which
 * runs the runner script with the payload and lets it write its own store.
 * Until 2026-12 this called `putKV`, which does not exist: every call rejected
 * as unimplemented, the catch swallowed it, and the runner never had a config.
 */
async function writeRunnerKV(runner, config) {
  let timer
  // Belt and braces: the dispatch is a handful of KV writes and answers at
  // once, but the caller awaits it before raising its own alerts, and a stuck
  // runner must not cost the user those.
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('background runner timed out')), 5000)
  })
  try {
    return await Promise.race([
      runner.dispatchEvent({ label: RUNNER_LABEL, event: RUNNER_EVENT, details: { config } }),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** The runner's answer to a config write, as a list of seen alert keys. */
export function runnerSeenKeys(reply) {
  const blob = typeof reply?.seen === 'string' ? reply.seen : ''
  return blob.split('\n').filter(Boolean)
}

let modulePromise = null

/**
 * Whether the last config hand-off reached a runner that understands it, for
 * the Settings row. An APK older than the 2026-12 fix still has a runner, but
 * one that ignores the config and answers with nothing — indistinguishable
 * from working unless the answer is checked.
 *
 * state: 'unknown' | 'no-plugin' | 'configured' | 'old-runner' | 'error'
 */
let runnerStatus = { state: 'unknown', detail: '' }
const runnerListeners = new Set()

function setRunnerStatus(state, detail = '') {
  runnerStatus = { state, detail: String(detail).slice(0, 200) }
  runnerListeners.forEach(fn => fn(runnerStatus))
}

export const getRunnerStatus = () => runnerStatus

export function subscribeRunnerStatus(fn) {
  runnerListeners.add(fn)
  return () => runnerListeners.delete(fn)
}


// Resolves to the module, not the plugin: a Capacitor plugin Proxy answers
// `then`, so a promise resolved with one never settles (see loadModule in
// nativeNotifications.js).
function loadModule() {
  if (!modulePromise) {
    modulePromise = import('@capacitor/background-runner').catch(() => null)
  }
  return modulePromise
}

/**
 * The identity a move is matched on, truncated.
 *
 * MUST match watchKey() in the runner — they cannot share code across the
 * context boundary, so this pairing is load-bearing and a test pins the format.
 *
 * 16 hex characters is 64 bits. Across ~4k watched printings a collision is
 * vanishingly unlikely, and the saving is real: the full ids for this
 * collection would be ~62 KB of SharedPreferences rather than ~29 KB.
 */
export function watchKey(scryfallId, finish) {
  return String(scryfallId).slice(0, 16) + (finish === 'foil' ? 'f' : 'n')
}

/**
 * Which owned printings are worth mirroring.
 *
 * Not the whole collection: this one has 12,359 distinct printings, of which
 * 3,651 are worth 0.50 or more (measured 2026-09-14). A card essentially has to
 * be worth about the money threshold to move by it — going from 0.20 to 1.20 is
 * a 500% jump — so half the threshold is a generous floor that still cuts the
 * list by about 70%.
 *
 * `priceOf` is injected so this stays pure and testable.
 */
export function buildWatchlist(cards, minValue, priceOf) {
  const floor = Math.max(0, (Number(minValue) || ALERT_DEFAULTS.price_alert_min_value) / 2)
  const keys = new Set()

  for (const card of cards || []) {
    const sid = card?.scryfall_id
    if (!sid) continue
    const price = priceOf(card)
    if (!(price >= floor)) continue
    keys.add(watchKey(sid, card.foil ? 'foil' : 'normal'))
  }
  return [...keys]
}

/**
 * Mirrors the current settings and watchlist into the runner's store.
 *
 * Called whenever the app has the collection to hand. Cheap enough to repeat:
 * it is a handful of string writes, and being up to date matters more than
 * avoiding them.
 *
 * Resolves to the alert keys the runner has already raised — empty when the
 * installed APK's runner predates that reply — or null when nothing was synced
 * (web, no plugin, or the runner could not be reached).
 */
export async function syncBackgroundAlerts({ cards, settings, supabaseUrl, anonKey, priceOf, seenKeys }) {
  if (!isNativeApp()) return null
  let available = true
  try { available = Capacitor.isPluginAvailable('BackgroundRunner') } catch { /* assume present */ }
  const runner = available ? (await loadModule())?.BackgroundRunner : null
  if (!runner) {
    setRunnerStatus('no-plugin')
    return null
  }
  if (!supabaseUrl || !anonKey) return null

  const source = historySource(settings?.price_source)
  const minValue = settings?.price_alert_min_value ?? ALERT_DEFAULTS.price_alert_min_value
  const watch = buildWatchlist(cards, minValue, priceOf)

  const values = {
    bgUrl: supabaseUrl,
    bgKey: anonKey,
    bgCurrency: source.currency,
    bgSymbol: source.symbol,
    bgMinPct: String(settings?.price_alert_pct ?? ALERT_DEFAULTS.price_alert_pct),
    bgMinValue: String(minValue),
    bgDays: String(settings?.price_alert_days ?? ALERT_DEFAULTS.price_alert_days),
    bgWatch: watch.join('\n'),
    // Lets the runner read social notifications without holding a session —
    // see the migration for why that matters.
    bgNotifyKey: settings?.notification_key || '',
  }

  // Anything the app has already raised is marked seen for the runner too.
  // Without this the two paths notify about the same move independently: the
  // runner keeps its own seen-set and cannot read the notifications table, so
  // it has no other way to know the app got there first.
  if (seenKeys?.length) values.bgSeen = seenKeys.slice(-400).join('\n')

  try {
    const reply = await writeRunnerKV(runner, values)
    // Only the fixed runner answers a config event with { seen }.
    setRunnerStatus(reply && 'seen' in reply ? 'configured' : 'old-runner')
    return runnerSeenKeys(reply)
  } catch (e) {
    setRunnerStatus('error', e?.message || e)
    return null
  }
}

// The runner merges nonempty bgSeen writes. Include moves delivered since
// the initial sync so the next background check won't repeat them.
export async function rememberBackgroundPriceKeys(keys) {
  if (!keys?.length || !isNativeApp()) return
  const runner = (await loadModule())?.BackgroundRunner
  if (runner) await writeRunnerKV(runner, { bgSeen: keys.join('\n') })
}

/**
 * Clears the mirrored data so the runner stops finding anything to report.
 *
 * Used when phone notifications are switched off, and on sign-out: leaving a
 * watchlist behind would keep notifying about a collection nobody is signed
 * into.
 */
export async function clearBackgroundAlerts() {
  if (!isNativeApp()) return
  const runner = (await loadModule())?.BackgroundRunner
  if (!runner) return
  // bgSince too: the next account signed in on this phone must not inherit
  // the previous one's "already notified up to" marker.
  const blank = Object.fromEntries([...KV_KEYS, 'bgSeen', 'bgSince'].map(key => [key, '']))
  try {
    await writeRunnerKV(runner, blank)
  } catch {
    // Nothing to recover — the runner treats missing config as "do nothing".
  }
}
