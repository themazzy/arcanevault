import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from './Auth'
import { useSettings } from './SettingsContext'
import { PHONE_NOTIFICATIONS_CHANGED, startPush, stopPush } from '../lib/pushNotifications'

/**
 * Keeps this phone registered for push while phone notifications are on, and
 * routes a tapped push to its page. Renders nothing; does nothing off Android.
 *
 * Re-runs when Settings reports a change, because turning the toggle on for a
 * fresh install grants the OS permission without changing the stored setting
 * (it already defaults to on), so no setting dependency would notice.
 */
export default function PushRegistrar() {
  const { user } = useAuth() ?? {}
  const settings = useSettings()
  const navigate = useNavigate()
  const phoneEnabled = settings?.phone_notifications_enabled !== false

  useEffect(() => {
    if (!user?.id) return undefined
    if (!phoneEnabled) {
      stopPush().catch(() => {})
      return undefined
    }
    const run = () => { startPush({ onOpen: route => navigate(route) }).catch(() => {}) }
    run()
    window.addEventListener(PHONE_NOTIFICATIONS_CHANGED, run)
    return () => window.removeEventListener(PHONE_NOTIFICATIONS_CHANGED, run)
  }, [user?.id, phoneEnabled, navigate])

  return null
}
