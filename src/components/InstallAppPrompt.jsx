import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { AddIcon, CloseIcon, IosShareIcon } from '../icons'
import {
  detectPhonePlatform, hasInstallPrompt, isNativeShell, isStandaloneDisplay,
  markInstalled, pickInstallOffer, readSnoozedUntil, runInstallPrompt,
  snoozeInstallPrompt, subscribeInstallPrompt,
} from '../lib/installPrompt'
import ui from './UI.module.css'
import popup from './Popup.module.css'
import styles from './InstallAppPrompt.module.css'

// Let the page settle first: a popup over a page that is still loading reads
// as an ad, and Chrome's install event can arrive a moment after load.
export const SHOW_DELAY_MS = 4000

const WEB_APP_BODY = 'Add DeckLoom to your home screen. It opens full screen, like an app, with no browser bars.'

const COPY = {
  prompt: { title: 'Install DeckLoom', body: WEB_APP_BODY, action: 'Install' },
  apk: { title: 'Get the DeckLoom app', body: 'The Android app has the faster camera scanner and phone notifications.', action: 'See the app' },
  store: { title: 'Get the DeckLoom app', body: 'The iPhone app opens straight from your Home Screen.', action: 'Get the app' },
  homescreen: { title: 'Add DeckLoom to your Home Screen', body: 'It opens full screen, like an app, with no browser bars.' },
}

function currentOffer() {
  return pickInstallOffer({
    platform: detectPhonePlatform(navigator.userAgent, { maxTouchPoints: navigator.maxTouchPoints || 0 }),
    isNative: isNativeShell(),
    isStandalone: isStandaloneDisplay(),
    canPromptInstall: hasInstallPrompt(),
    snoozedUntil: readSnoozedUntil(),
  })
}

/**
 * Bottom card suggesting the phone app (or the closest install there is) to
 * people using DeckLoom in a phone browser. Reports whether it is showing so
 * Layout can hold back the feedback nudge, which sits in the same corner.
 */
export default function InstallAppPrompt({ onVisibleChange }) {
  const [ready, setReady] = useState(false)
  const [offer, setOffer] = useState(null)

  useEffect(() => {
    const timer = setTimeout(() => { setReady(true); setOffer(currentOffer()) }, SHOW_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])

  // Chrome's install event may land after the delay, or be used up elsewhere.
  useEffect(() => {
    if (!ready) return undefined
    return subscribeInstallPrompt(() => setOffer(currentOffer()))
  }, [ready])

  const visible = ready && offer != null
  useEffect(() => { onVisibleChange?.(visible) }, [visible, onVisibleChange])

  if (!visible) return null

  const close = () => { snoozeInstallPrompt(); setOffer(null) }

  const install = async () => {
    const outcome = await runInstallPrompt()
    if (outcome === 'accepted') markInstalled()
    else snoozeInstallPrompt()
    setOffer(null)
  }

  const copy = COPY[offer.kind]
  // The APK is offered through /android, which explains the beta first and
  // counts the download; the store link (none yet) would go straight out.
  const linkUrl = offer.kind === 'store' ? offer.url : null

  return (
    <div className={styles.card} role="dialog" aria-label={copy.title}>
      <button type="button" className={styles.close} onClick={close} aria-label="Dismiss">
        <CloseIcon size={16} />
      </button>
      <h2 className={popup.title}>{copy.title}</h2>
      <p className={popup.body}>{copy.body}</p>

      {offer.kind === 'prompt' && (
        <p className={styles.note}>
          A standalone Android app with the faster camera scanner is on its way.
          {offer.apkUrl && (
            <> <Link to="/android" onClick={() => { snoozeInstallPrompt(); setOffer(null) }}>Try the test version</Link>.</>
          )}
        </p>
      )}

      {offer.kind === 'homescreen' && (
        <ol className={styles.steps}>
          <li>Tap <span className={styles.glyph}><IosShareIcon size={15} /></span> <strong>Share</strong> in the browser bar.</li>
          <li>Choose <span className={styles.glyph}><AddIcon size={13} /></span> <strong>Add to Home Screen</strong>.</li>
        </ol>
      )}

      <div className={popup.actions}>
        {offer.kind === 'homescreen' ? (
          <button type="button" className={`${ui.btn} ${popup.primary}`} onClick={close}>Got it</button>
        ) : (
          <>
            <button type="button" className={`${ui.btn} ${popup.later}`} onClick={close}>Not now</button>
            {offer.kind === 'apk' ? (
              <Link
                className={`${ui.btn} ${popup.primary} ${styles.link}`}
                to="/android"
                onClick={() => { snoozeInstallPrompt(); setOffer(null) }}
              >
                {copy.action}
              </Link>
            ) : linkUrl ? (
              <a
                className={`${ui.btn} ${popup.primary} ${styles.link}`}
                href={linkUrl}
                rel="noopener noreferrer"
                onClick={() => snoozeInstallPrompt()}
              >
                {copy.action}
              </a>
            ) : (
              <button type="button" className={`${ui.btn} ${popup.primary}`} onClick={install}>{copy.action}</button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
