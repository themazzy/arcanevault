// Android app monitoring (admin panel → Android app). Three records, all in
// Supabase and all written through SECURITY DEFINER RPCs — clients have no
// table access (migration 20270102130000_android_app_monitoring.sql):
//
// - a tap on Download on /android: one counter per day (signed in / signed
//   out), plus, for a signed-in account, first/last tap and a tap count;
// - an app open inside the Android app: account, build, first/last seen and
//   the number of days seen. Sent at most once a day per build from a phone.
//
// Every call is fire-and-forget. Monitoring must never get in the way of a
// download or an app start, so a failure (offline, older database) is ignored.

import { sb } from './supabase'

const SEEN_KEY = 'av_android_app_seen'

export function recordAndroidDownload(source) {
  const src = ['android', 'desktop', 'other'].includes(source) ? source : 'other'
  try {
    sb.rpc('record_android_download', { p_source: src }).then(() => {}, () => {})
  } catch { /* ignore */ }
}

/** True when this account/build has not been reported today on this phone. */
export function shouldReportAppOpen(raw, userId, build, today) {
  if (!userId || !Number.isFinite(build) || build <= 0) return false
  try {
    const seen = JSON.parse(raw || 'null')
    return !(seen && seen.userId === userId && seen.build === build && seen.day === today)
  } catch { return true }
}

export async function recordAndroidAppOpen(userId, build) {
  const today = new Date().toISOString().slice(0, 10)
  let raw = null
  try { raw = localStorage.getItem(SEEN_KEY) } catch { /* private mode */ }
  if (!shouldReportAppOpen(raw, userId, build, today)) return
  try {
    const { error } = await sb.rpc('record_android_app_open', { p_build: build })
    if (error) return
    localStorage.setItem(SEEN_KEY, JSON.stringify({ userId, build, day: today }))
  } catch { /* ignore */ }
}

export async function fetchAndroidAppSummary(days = 30) {
  const { data, error } = await sb.rpc('admin_android_app_summary', { p_days: days })
  if (error) throw error
  return data
}
