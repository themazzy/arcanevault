import { describe, expect, it } from 'vitest'
import { detectPhonePlatform, pickInstallOffer } from './installPrompt'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1'
const ANDROID_PHONE = 'Mozilla/5.0 (Linux; Android 15; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15'
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

describe('detectPhonePlatform', () => {
  it('finds iPhones and Android phones only', () => {
    expect(detectPhonePlatform(IPHONE)).toBe('ios')
    expect(detectPhonePlatform(ANDROID_PHONE)).toBe('android')
    expect(detectPhonePlatform(ANDROID_TABLET)).toBeNull()
    expect(detectPhonePlatform(IPAD, { maxTouchPoints: 5 })).toBeNull()
    expect(detectPhonePlatform(DESKTOP)).toBeNull()
  })
})

describe('pickInstallOffer', () => {
  const base = { apkUrl: '', iosUrl: '', now: 1000 }

  it('never shows inside the app, an installed web app, or on a desktop', () => {
    expect(pickInstallOffer({ ...base, platform: 'ios', isNative: true })).toBeNull()
    expect(pickInstallOffer({ ...base, platform: 'android', isStandalone: true, canPromptInstall: true })).toBeNull()
    expect(pickInstallOffer({ ...base, platform: null })).toBeNull()
  })

  it('stays quiet while snoozed and comes back after', () => {
    expect(pickInstallOffer({ ...base, platform: 'ios', snoozedUntil: 2000 })).toBeNull()
    expect(pickInstallOffer({ ...base, platform: 'ios', snoozedUntil: 500 })).toEqual({ platform: 'ios', kind: 'homescreen' })
  })

  it('on Android offers the web-app install, then the APK, else nothing', () => {
    expect(pickInstallOffer({ ...base, platform: 'android', canPromptInstall: true }))
      .toEqual({ platform: 'android', kind: 'prompt', apkUrl: null })
    expect(pickInstallOffer({ ...base, platform: 'android', canPromptInstall: true, apkUrl: 'https://dl.example/x.apk' }))
      .toEqual({ platform: 'android', kind: 'prompt', apkUrl: 'https://dl.example/x.apk' })
    expect(pickInstallOffer({ ...base, platform: 'android', apkUrl: 'https://dl.example/x.apk' }))
      .toEqual({ platform: 'android', kind: 'apk', url: 'https://dl.example/x.apk' })
    // A popup with nowhere to send people is worse than none.
    expect(pickInstallOffer({ ...base, platform: 'android' })).toBeNull()
  })

  it('on iPhone prefers an App Store link, else Add to Home Screen', () => {
    expect(pickInstallOffer({ ...base, platform: 'ios', iosUrl: 'https://apps.example/x' }))
      .toEqual({ platform: 'ios', kind: 'store', url: 'https://apps.example/x' })
    expect(pickInstallOffer({ ...base, platform: 'ios' })).toEqual({ platform: 'ios', kind: 'homescreen' })
  })
})
