// Settings text for the phone's push and background-check status. Kept out of
// pushNotifications.js / backgroundAlerts.js because those load with the app
// shell, and this text is only ever read on the Settings page.

/** The Settings line for a push status. */
export function describePushStatus({ state, detail } = {}) {
  switch (state) {
    case 'registered': return 'Connected. Likes, comments, follows, trades and daily price alerts arrive even when the app is closed.'
    case 'registering': return 'Connecting to Firebase…'
    case 'no-plugin': return 'This APK predates instant notifications. Install the latest APK.'
    case 'no-permission': return 'Notifications are not allowed for DeckLoom in Android settings.'
    case 'off': return 'Off, because Show on Phone is off.'
    case 'error': return `Failed to connect${detail ? `: ${detail}` : '.'}`
    default: return 'Not available here.'
  }
}

/** The Settings line for a runner status. */
export function describeRunnerStatus({ state, detail } = {}) {
  switch (state) {
    case 'not-needed': return 'Not needed on this phone: price alerts arrive as instant notifications.'
    case 'configured': return 'Set up. Android runs it about every 6 hours while the app is closed.'
    case 'old-runner': return 'This APK has the old background check, which never runs. Install the latest APK.'
    case 'no-plugin': return 'This APK has no background check. Install the latest APK.'
    case 'error': return `Could not set it up${detail ? `: ${detail}` : '.'}`
    default: return 'Checking…'
  }
}
