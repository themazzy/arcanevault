import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { SectionHeader } from '../components/UI'
import { AddIcon, BellIcon, ImportIcon, IosShareIcon, ScannerIcon, SyncIcon } from '../icons'
import { ANDROID_APK_URL, detectPhonePlatform } from '../lib/installPrompt'
import { checkAndroidUpdate, isAndroidApp, needsUninstallFirst } from '../lib/androidUpdate'
import { recordAndroidDownload } from '../lib/androidAppStats'
import qrUrl from './android-app-qr.svg'
import ui from '../components/UI.module.css'
import legal from './Legal.module.css'
import styles from './AndroidApp.module.css'

// Public page behind every "Android App" entry: the phone menu, the desktop
// account menu and the in-app update notice. It says what the beta is and
// what it adds before offering the ~86 MB download (Jan, 2027-01-02), and it
// is where a download is counted (recordAndroidDownload).

const FEATURES = [
  {
    icon: ScannerIcon,
    title: 'A faster card scanner',
    body: 'The app uses the phone camera directly to find the card while you hold it, and reads the collector number on the phone itself, so it finds the exact printing more often.',
  },
  {
    icon: BellIcon,
    title: 'Notifications on your phone',
    body: 'Likes, comments, follows and trade proposals arrive as phone notifications, plus a morning summary of your price alerts.',
  },
  {
    icon: AddIcon,
    title: 'Opens like an app',
    body: 'Full screen from your home screen, with no browser bars.',
  },
  {
    icon: SyncIcon,
    title: 'Same account, same collection',
    body: 'Sign in with the account you use on the website. Everything stays in sync between the two.',
  },
]

const PLATFORM = typeof navigator !== 'undefined'
  ? detectPhonePlatform(navigator.userAgent, { maxTouchPoints: navigator.maxTouchPoints || 0 })
  : null

function DownloadButton({ source, label = 'Download the app' }) {
  return (
    <a
      className={`${ui.btn} ${ui.primary} ${styles.download}`}
      href={ANDROID_APK_URL}
      rel="noopener noreferrer"
      onClick={() => recordAndroidDownload(source)}
    >
      <ImportIcon size={16} />
      {label}
    </a>
  )
}

function InAppStatus() {
  const [state, setState] = useState(null)
  useEffect(() => {
    let cancelled = false
    checkAndroidUpdate({ force: true }).then(v => { if (!cancelled) setState(v || { failed: true }) })
    return () => { cancelled = true }
  }, [])

  if (!state) return <p className={styles.meta}>Checking for a newer version…</p>
  if (state.failed || !state.latest) return <p className={styles.meta}>Could not check for a newer version right now.</p>
  if (!state.available) {
    return <p className={styles.meta}>You have the latest version (build {state.installed}).</p>
  }
  return (
    <>
      <p className={styles.meta}>
        A new version is ready: build {state.latest.build}. You have build {state.installed}.
        Install it over this one and your data stays.
      </p>
      {needsUninstallFirst(state.installed) && (
        <p className={styles.warning}>
          Your build was signed before the beta moved to one shared signing key, so Android
          won&apos;t install the new one over it. Uninstall this app first, then install the download.
          Your collection is kept on your account, so nothing is lost.
        </p>
      )}
      <div className={styles.actions}><DownloadButton source="android" label="Download the update" /></div>
    </>
  )
}

function DownloadCard() {
  if (isAndroidApp()) {
    return (
      <>
        <div className={legal.navTitle}>This app</div>
        <InAppStatus />
      </>
    )
  }
  if (PLATFORM === 'android') {
    return (
      <>
        <div className={legal.navTitle}>Download</div>
        <p className={styles.meta}>Android 7.0 or newer, about 86 MB.</p>
        <div className={styles.actions}><DownloadButton source="android" /></div>
      </>
    )
  }
  if (PLATFORM === 'ios') {
    return (
      <>
        <div className={legal.navTitle}>On iPhone</div>
        <p className={styles.meta}>There is no iPhone app yet. You can add DeckLoom to your Home Screen instead:</p>
        <ol className={styles.steps}>
          <li>Tap <span className={styles.glyph}><IosShareIcon size={15} /></span> <strong>Share</strong> in Safari.</li>
          <li>Choose <span className={styles.glyph}><AddIcon size={13} /></span> <strong>Add to Home Screen</strong>.</li>
        </ol>
      </>
    )
  }
  return (
    <>
      <div className={legal.navTitle}>Get it on your phone</div>
      <img className={styles.qr} src={qrUrl} width="180" height="180" alt="QR code that opens this page on a phone" />
      <p className={styles.meta}>
        Scan this with your Android phone&apos;s camera, or open <strong>deckloom.app/android</strong> on it.
        Android 7.0 or newer, about 86 MB.
      </p>
      <div className={styles.actions}><DownloadButton source="desktop" label="Download the APK file" /></div>
    </>
  )
}

export default function AndroidAppPage() {
  return (
    <div className={legal.page}>
      <SectionHeader title="DeckLoom for Android" />
      <Link to="/" className={legal.backLink}>← Back to DeckLoom</Link>

      <div className={legal.hero}>
        <div className={legal.heroCard}>
          <div className={legal.eyebrow}>Beta</div>
          <h1 className={legal.title}>DeckLoom for Android</h1>
          <p className={legal.lead}>
            The Android app is DeckLoom with a faster camera scanner and phone notifications.
            It is a test version while we finish it, so it installs from a file on our own site
            rather than from Google Play.
          </p>
        </div>
        <div className={legal.navCard}>
          <DownloadCard />
        </div>
      </div>

      <div className={legal.content}>
        <section className={legal.section}>
          <h2>What the app adds</h2>
          <div className={legal.cardGrid}>
            {FEATURES.map(({ icon: Icon, title, body }) => (
              <div key={title} className={legal.infoCard}>
                <h3 className={`${legal.cardTitle} ${styles.featureTitle}`}><Icon size={16} />{title}</h3>
                <p>{body}</p>
              </div>
            ))}
          </div>
        </section>

        <section className={legal.section}>
          <h2>About the beta</h2>
          <ul className={styles.list}>
            <li>The first time, Android asks you to allow installs from your browser. That is normal for an app that doesn&apos;t come from Google Play.</li>
            <li>When a new version is out, the app tells you and links back here. Install it over the old one and everything stays as it was.</li>
            <li>It may still have rough edges. If something breaks, tell us through Bug / Feature Request in the menu.</li>
            <li>The website keeps working as before, on every device. The app is an extra, not a replacement.</li>
          </ul>
        </section>
      </div>
    </div>
  )
}
