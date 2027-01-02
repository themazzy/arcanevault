import { useEffect, useState } from 'react'
import { CloseIcon } from '../icons'
import {
  CHECK_EVERY_MS, UPDATE_SNOOZE_KEY, checkAndroidUpdate, getInstalledBuild,
  isUpdateSnoozed, snoozeUpdate,
} from '../lib/androidUpdate'
import { recordAndroidAppOpen, recordAndroidDownload } from '../lib/androidAppStats'
import ui from './UI.module.css'
import popup from './Popup.module.css'
import styles from './InstallAppPrompt.module.css'

function readSnooze() {
  try { return localStorage.getItem(UPDATE_SNOOZE_KEY) } catch { return null }
}

/**
 * Android app only (Layout lazy-loads it there). Reports this phone's build
 * for the admin panel, checks download.deckloom.app/latest.json, tells Layout
 * whether an update exists (for the menu entry), and shows a small
 * "Update available" card whose button downloads the APK. "Later" hides the card for that build for 3 days; a
 * newer build shows it again at once.
 */
export default function AppUpdateNotice({ userId, hidden, onStatus, onVisibleChange }) {
  const [status, setStatus] = useState(null)
  const [snoozed, setSnoozed] = useState(false)

  useEffect(() => {
    if (!userId) return
    getInstalledBuild().then(build => recordAndroidAppOpen(userId, build), () => {})
  }, [userId])

  useEffect(() => {
    let cancelled = false
    const run = () => checkAndroidUpdate().then(v => {
      if (cancelled || !v) return
      setStatus(v)
      setSnoozed(isUpdateSnoozed(v.latest, readSnooze()))
    })
    const first = setTimeout(run, 5000) // after the first paint and the app's own startup work
    const every = setInterval(run, CHECK_EVERY_MS)
    return () => { cancelled = true; clearTimeout(first); clearInterval(every) }
  }, [])

  const available = !!status?.available
  useEffect(() => { onStatus?.(available) }, [available, onStatus])
  const visible = available && !snoozed && !hidden
  useEffect(() => { onVisibleChange?.(visible) }, [visible, onVisibleChange])

  if (!visible) return null

  const later = () => { snoozeUpdate(status.latest); setSnoozed(true) }
  // Straight to the download: someone inside the app already knows what it is.
  const open = () => { recordAndroidDownload('android'); snoozeUpdate(status.latest); setSnoozed(true) }

  return (
    <div className={styles.card} role="dialog" aria-label="Update available">
      <button type="button" className={styles.close} onClick={later} aria-label="Dismiss">
        <CloseIcon size={16} />
      </button>
      <h2 className={popup.title}>Update available</h2>
      <div className={popup.actions}>
        <button type="button" className={`${ui.btn} ${popup.later}`} onClick={later}>Later</button>
        <a
          className={`${ui.btn} ${popup.primary} ${styles.link}`}
          href={status.latest.url}
          rel="noopener noreferrer"
          onClick={open}
        >
          Update
        </a>
      </div>
    </div>
  )
}
